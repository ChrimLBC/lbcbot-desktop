using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

/*
 * Windows' output devices and volume mixer, for src/main/sound.js. Compiled when it starts (sound.js's START), with the
 * C# 5 compiler every Windows has: so nothing newer than C# 5 here.
 *
 * One JSON request per line in ({ op, ... }), one JSON answer per line out ({ ok, ... } or { ok: false, error }). It ends
 * when its input does, so it never outlives the app.
 *
 * Two of Windows' own interfaces used here are undocumented, as in every tool that does this (EarTrumpet, SoundSwitch):
 * IPolicyConfig sets the default device, and AudioPolicyConfig the device of one app, which is the "Output device" of
 * Settings > System > Sound > Volume mixer. Windows keeps an app's device itself, by the program's path, once it is set.
 */
public static class LbcSound
{
    const int Render = 0, Active = 1, Unplugged = 8;
    const string DevicePrefix = @"\\?\SWD#MMDEVAPI#", DeviceSuffix = "#{e6327cad-dcec-4949-ae8a-991e976a79d2}";
    static readonly string[] Roles = { "console", "multimedia", "communications" };

    public static void Run()
    {
        var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        var json = new JavaScriptSerializer();
        output.WriteLine("{\"ready\":true}");
        string line;
        while ((line = input.ReadLine()) != null)
        {
            Dictionary<string, object> answer;
            try
            {
                answer = Handle(json.Deserialize<Dictionary<string, object>>(line));
                answer["ok"] = true;
            }
            catch (Exception e)
            {
                answer = new Dictionary<string, object> { { "ok", false }, { "error", e.GetBaseException().Message } };
            }
            output.WriteLine(json.Serialize(answer));
            GC.Collect(); // lets go of the sessions and devices it held
        }
    }

    static Dictionary<string, object> Handle(Dictionary<string, object> request)
    {
        switch ((string)request["op"])
        {
            case "state": return State();
            case "defaults":
                foreach (string role in Roles)
                    if (request.ContainsKey(role) && request[role] != null) SetDefault((string)request[role], Array.IndexOf(Roles, role));
                return new Dictionary<string, object>();
            case "route":
                string was;
                int told = Route((string)request["exe"], request.ContainsKey("device") ? (string)request["device"] : null, out was);
                return new Dictionary<string, object> { { "count", told }, { "was", was } };
            case "volume": return new Dictionary<string, object> { { "count", Volume((string)request["exe"], Convert.ToSingle(request["volume"])) } };
            default: throw new ArgumentException("Unknown request.");
        }
    }

    // ---- What there is ----

    class App
    {
        public string Exe, Path, Name, Device;
        public float Volume = -1;
        public bool Muted, Sounding;
        public HashSet<string> On = new HashSet<string>();
        public int Pid;
    }

    static Dictionary<string, object> State()
    {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        var devices = new List<object>();
        foreach (IMMDevice device in Devices(enumerator, Active | Unplugged))
        {
            int state;
            Check(device.GetState(out state));
            devices.Add(new Dictionary<string, object> { { "id", IdOf(device) }, { "name", NameOf(device) }, { "connected", state == Active } });
        }

        var defaults = new Dictionary<string, object>();
        for (int role = 0; role < Roles.Length; role++)
        {
            IMMDevice device;
            defaults[Roles[role]] = enumerator.GetDefaultAudioEndpoint(Render, role, out device) == 0 ? IdOf(device) : null;
        }

        // The apps with a sound session, one entry per program: an app's processes, and an update's new path, are one app.
        var apps = new SortedDictionary<string, App>(StringComparer.OrdinalIgnoreCase);
        EachSession(enumerator, delegate(string deviceId, int pid, IAudioSessionControl2 session)
        {
            string path = PathOf(pid);
            if (path == null) return;
            string exe = System.IO.Path.GetFileName(path).ToLowerInvariant();
            App app;
            if (!apps.TryGetValue(exe, out app)) apps[exe] = app = new App { Exe = exe, Path = path, Pid = pid, Name = TitleOf(path), Device = DeviceOf(pid) };
            if (app.Device == null) app.Device = DeviceOf(pid);
            int state;
            bool sounding = session.GetState(out state) == 0 && state == 1;
            var volume = (ISimpleAudioVolume)session;
            float level;
            bool muted;
            // (Sessions left on a device the app has moved off keep their old volume: one that is sounding says it best.)
            if ((app.Volume < 0 || (sounding && !app.Sounding)) && volume.GetMasterVolume(out level) == 0 && volume.GetMute(out muted) == 0) { app.Volume = level; app.Muted = muted; }
            app.Sounding |= sounding;
            app.On.Add(deviceId);
        });
        var list = new List<object>();
        foreach (App app in apps.Values)
            list.Add(new Dictionary<string, object> { { "exe", app.Exe }, { "name", app.Name }, { "device", app.Device }, { "volume", Math.Round(app.Volume, 3) }, { "muted", app.Muted }, { "sounding", app.Sounding }, { "on", new List<string>(app.On) } });
        return new Dictionary<string, object> { { "devices", devices }, { "defaults", defaults }, { "apps", list }, { "running", Running() } };
    }

    /// <summary>The programs running, by file name: one that has made no sound yet can be sent to its device already.</summary>
    static List<string> Running()
    {
        var names = new SortedSet<string>();
        foreach (Process process in Process.GetProcesses())
            using (process) names.Add(process.ProcessName.ToLowerInvariant() + ".exe");
        return new List<string>(names);
    }

    // ---- Changing it ----

    static void SetDefault(string deviceId, int role)
    {
        Check(((IPolicyConfig)new PolicyConfigClient()).SetDefaultEndpoint(deviceId, role));
    }

    /// <summary>Send a program to `device` (null: to the default). Answers how many of its processes were told (0 when it isn't running); `was`: where it went before.</summary>
    static int Route(string exe, string device, out string was)
    {
        // Its processes with a sound session, and one more for every place it runs from (Windows keeps the choice by path).
        var pids = new HashSet<int>();
        var told = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        EachSession((IMMDeviceEnumerator)new MMDeviceEnumerator(), delegate(string id, int pid, IAudioSessionControl2 session)
        {
            string path = PathOf(pid);
            if (path != null && SameExe(path, exe)) { pids.Add(pid); told.Add(path); }
        });
        foreach (Process process in Process.GetProcessesByName(System.IO.Path.GetFileNameWithoutExtension(exe)))
            using (process)
            {
                string path = PathOf(process.Id);
                if (path != null && SameExe(path, exe) && told.Add(path)) pids.Add(process.Id);
            }
        int count = 0;
        was = null;
        foreach (int pid in pids)
        {
            if (was == null) was = DeviceOf(pid);
            // (One that has just closed is no failure.)
            if (SetDeviceOf(pid, device)) count++;
        }
        return count;
    }

    static int Volume(string exe, float volume)
    {
        int count = 0;
        Guid context = Guid.Empty;
        EachSession((IMMDeviceEnumerator)new MMDeviceEnumerator(), delegate(string id, int pid, IAudioSessionControl2 session)
        {
            string path = PathOf(pid);
            if (path == null || !SameExe(path, exe)) return;
            if (((ISimpleAudioVolume)session).SetMasterVolume(Math.Max(0, Math.Min(1, volume)), ref context) == 0) count++;
        });
        return count;
    }

    // ---- Devices and sessions ----

    static List<IMMDevice> Devices(IMMDeviceEnumerator enumerator, int states)
    {
        IMMDeviceCollection all;
        Check(enumerator.EnumAudioEndpoints(Render, states, out all));
        int count;
        Check(all.GetCount(out count));
        var list = new List<IMMDevice>();
        for (int i = 0; i < count; i++)
        {
            IMMDevice device;
            if (all.Item(i, out device) == 0) list.Add(device);
        }
        return list;
    }

    delegate void OnSession(string deviceId, int pid, IAudioSessionControl2 session);

    static void EachSession(IMMDeviceEnumerator enumerator, OnSession visit)
    {
        Guid iid = typeof(IAudioSessionManager2).GUID;
        foreach (IMMDevice device in Devices(enumerator, Active))
        {
            object manager;
            IAudioSessionEnumerator sessions;
            int count;
            // (A device can go while it is being read.)
            if (device.Activate(ref iid, 23, IntPtr.Zero, out manager) != 0 || ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions) != 0 || sessions.GetCount(out count) != 0) continue;
            string id = IdOf(device);
            for (int i = 0; i < count; i++)
            {
                object found;
                if (sessions.GetSession(i, out found) != 0) continue;
                var session = found as IAudioSessionControl2;
                int pid;
                // (0: Windows' own sounds.)
                if (session != null && session.IsSystemSoundsSession() != 0 && session.GetProcessId(out pid) >= 0 && pid != 0) visit(id, pid, session);
            }
        }
    }

    static string IdOf(IMMDevice device)
    {
        string id;
        Check(device.GetId(out id));
        return id;
    }

    static string NameOf(IMMDevice device)
    {
        IPropertyStore store;
        var key = new PropertyKey { Format = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), Id = 14 }; // PKEY_Device_FriendlyName
        PropVariant value;
        if (device.OpenPropertyStore(0, out store) != 0 || store.GetValue(ref key, out value) != 0) return null;
        try { return value.Type == 31 ? Marshal.PtrToStringUni(value.Pointer) : null; }
        finally { PropVariantClear(ref value); }
    }

    // ---- Programs ----

    static bool SameExe(string path, string exe) { return string.Equals(System.IO.Path.GetFileName(path), exe, StringComparison.OrdinalIgnoreCase); }

    static string PathOf(int pid)
    {
        IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION: enough even for one run as administrator
        if (process == IntPtr.Zero) return null;
        try
        {
            var name = new StringBuilder(1024);
            int size = name.Capacity;
            return QueryFullProcessImageName(process, 0, name, ref size) ? name.ToString() : null;
        }
        finally { CloseHandle(process); }
    }

    static string TitleOf(string path)
    {
        try
        {
            string title = FileVersionInfo.GetVersionInfo(path).FileDescription;
            if (!string.IsNullOrWhiteSpace(title)) return title.Trim();
        }
        catch (Exception) { }
        return System.IO.Path.GetFileNameWithoutExtension(path);
    }

    // ---- An app's own device: AudioPolicyConfig's functions 25 and 26 ----

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetPersisted(IntPtr self, int pid, int flow, int role, IntPtr device);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetPersisted(IntPtr self, int pid, int flow, int role, out IntPtr device);
    static IntPtr policy;
    static SetPersisted setPersisted;
    static GetPersisted getPersisted;

    static void Policy()
    {
        if (policy != IntPtr.Zero) return;
        IntPtr name = HString("Windows.Media.Internal.AudioPolicyConfig");
        try
        {
            Guid now = new Guid("ab3d4648-e242-459f-b02f-541c70306324"), before = new Guid("2a59116d-6c4f-45e0-a74f-707e3fef9258"); // Windows 11, Windows 10
            if (RoGetActivationFactory(name, ref now, out policy) != 0 && RoGetActivationFactory(name, ref before, out policy) != 0)
            {
                policy = IntPtr.Zero;
                throw new NotSupportedException("This version of Windows doesn't let LBCBot choose an app's device.");
            }
        }
        finally { WindowsDeleteString(name); }
        IntPtr functions = Marshal.ReadIntPtr(policy);
        setPersisted = (SetPersisted)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(functions, 25 * IntPtr.Size), typeof(SetPersisted));
        getPersisted = (GetPersisted)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(functions, 26 * IntPtr.Size), typeof(GetPersisted));
    }

    static string DeviceOf(int pid)
    {
        Policy();
        IntPtr device;
        if (getPersisted(policy, pid, Render, 1, out device) != 0 || device == IntPtr.Zero) return null;
        try
        {
            uint length;
            string id = Marshal.PtrToStringUni(WindowsGetStringRawBuffer(device, out length));
            if (string.IsNullOrEmpty(id)) return null;
            if (id.StartsWith(DevicePrefix)) id = id.Substring(DevicePrefix.Length);
            return id.EndsWith(DeviceSuffix) ? id.Substring(0, id.Length - DeviceSuffix.Length) : id;
        }
        finally { WindowsDeleteString(device); }
    }

    static bool SetDeviceOf(int pid, string device)
    {
        Policy();
        IntPtr id = string.IsNullOrEmpty(device) ? IntPtr.Zero : HString(DevicePrefix + device + DeviceSuffix);
        try { return setPersisted(policy, pid, Render, 1, id) == 0 & setPersisted(policy, pid, Render, 0, id) == 0; }
        finally { if (id != IntPtr.Zero) WindowsDeleteString(id); }
    }

    static IntPtr HString(string text)
    {
        IntPtr made;
        Check(WindowsCreateString(text, text.Length, out made));
        return made;
    }

    static void Check(int result) { if (result != 0) Marshal.ThrowExceptionForHR(result); }

    // ---- Windows ----

    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant value);
    [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr name, ref Guid iid, out IntPtr factory);
    [DllImport("combase.dll", CharSet = CharSet.Unicode)] static extern int WindowsCreateString(string text, int length, out IntPtr made);
    [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr text);
    [DllImport("combase.dll")] static extern IntPtr WindowsGetStringRawBuffer(IntPtr text, out uint length);

    [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid Format; public int Id; }
    [StructLayout(LayoutKind.Sequential)] struct PropVariant { public ushort Type; ushort a, b, c; public IntPtr Pointer; IntPtr d; }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }
    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")] class PolicyConfigClient { }

    // Only the functions called are written out; `_n` keeps the place of the ones before them.
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int context, IntPtr options, [MarshalAs(UnmanagedType.IUnknown)] out object made);
        [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        void _1(); void _2();
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2
    {
        void _1(); void _2();
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out int state);
        void _2(); void _3(); void _4(); void _5(); void _6(); void _7(); void _8(); void _9();
        void _10(); void _11();
        [PreserveSig] int GetProcessId(out int pid);
        [PreserveSig] int IsSystemSoundsSession();
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISimpleAudioVolume
    {
        [PreserveSig] int SetMasterVolume(float level, ref Guid context);
        [PreserveSig] int GetMasterVolume(out float level);
        [PreserveSig] int SetMute(bool mute, ref Guid context);
        [PreserveSig] int GetMute(out bool mute);
    }

    [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPolicyConfig
    {
        void _1(); void _2(); void _3(); void _4(); void _5(); void _6(); void _7(); void _8(); void _9(); void _10();
        [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int role);
    }
}
