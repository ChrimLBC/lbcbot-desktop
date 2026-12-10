'use strict';

/**
 * The Capture card's move list (HANDOFF-vtuber-capture CAP-2; the workspace's handoffs/vtuber/capture-moves.md, session 1): the prompter
 * shows one move at a time and the next, and each move's start and end goes into session.json's `marks` by its number. Main owns the list:
 * the page gets it from here, and a mark names a move only by its number, checked against this list.
 *
 * <p>`s`: the timer's seconds for the move (the time it asks for, plus a few to read the line); the whole list is about 15 minutes.
 */

const MOVES_ID = 'capture-session-1';

/* [group, text, seconds] */
const RAW = [
    ['Start', 'Look at the front camera and clap three times, sharply.', 8],
    ['Start', 'Slow big arm circles, both arms forward, for 10 seconds.', 15],
    ['Start', 'Slow big arm circles, both arms backward, for 10 seconds.', 15],
    ['Start', 'Reach up high, out wide, then down low, with each arm in turn.', 15],
    ['Start', 'Turn your upper body slowly to the left camera, then to the right camera, then back.', 12],
    ['Start', 'Lean toward each camera in turn, then sit back.', 12],
    ['Start', 'Rest your arms as you do on stream for 10 seconds.', 15],
    ['Crossing', 'Cross your arms at your waist, each way, twice.', 18],
    ['Crossing', 'Cross your arms at your chest, each way, twice.', 18],
    ['Crossing', 'Fold your arms properly (hands tucked), each way, and hold 3 seconds.', 20],
    ['Crossing', 'Make an X with your forearms in front of your face, each way.', 15],
    ['Crossing', 'Swipe your hands past each other in front of your chest, quickly, five times.', 10],
    ['Crossing', 'Reach across your body to touch the other side of the desk, each hand.', 15],
    ['Hands to the head', 'Rest your chin on your right hand for 3 seconds, then on your left.', 12],
    ['Hands to the head', 'Rest your chin on both fists for 3 seconds.', 8],
    ['Hands to the head', 'Cover your mouth with your right hand, then your left.', 10],
    ['Hands to the head', 'Touch your right ear with your right hand, then your left ear with your left.', 10],
    ['Hands to the head', 'Touch your far ear: right hand to left ear, then left hand to right ear.', 10],
    ['Hands to the head', 'Put your right hand on top of your head, then your left, then both.', 12],
    ['Hands to the head', 'Hands behind your head, fingers laced, leaning back, for 3 seconds.', 8],
    ['Hands to the head', 'One hand behind your head, the right then the left.', 10],
    ['Hands to the head', 'Scratch the top of your head, then the back of your head.', 10],
    ['Hands to the head', 'Pinch your chin, thinking, for 3 seconds.', 8],
    ['Hands to the head', 'Rub your eyes with both hands.', 8],
    ['Hands to the head', 'Put your hand on your opposite shoulder, each hand.', 10],
    ['Hands to the head', 'Press your palms together in front of your chest (prayer), then lace your fingers.', 10],
    ['Reaching toward the camera', 'Reach slowly straight toward the front camera with your right hand, then your left.', 15],
    ['Reaching toward the camera', 'Reach quickly toward the front camera, each hand.', 10],
    ['Reaching toward the camera', 'Point at the front camera, then at the left camera, then at the right camera.', 12],
    ['Reaching toward the camera', 'A slow punch toward the front camera, each hand.', 12],
    ['Reaching toward the camera', 'Hold your palm up flat toward the camera ("stop"), each hand.', 10],
    ['Everyday stream moves', 'Pick up your drink, sip, put it down, twice.', 20],
    ['Everyday stream moves', 'Type on your keyboard for 30 seconds.', 35],
    ['Everyday stream moves', 'Use your mouse for 15 seconds.', 20],
    ['Everyday stream moves', 'Talk to chat for 60 seconds, using your hands as you normally do.', 65],
    ['Everyday stream moves', 'Wave to the camera, with each hand.', 10],
    ['Everyday stream moves', 'Thumbs up, peace sign, then a heart with both hands.', 12],
    ['Everyday stream moves', 'Clap along for 5 seconds.', 10],
    ['Everyday stream moves', 'Shrug, palms up.', 8],
    ['Everyday stream moves', 'Facepalm, then both hands over your face.', 10],
    ["The picture's edges", 'Start with your arms resting below the desk, raise both hands to your face, then lower them, three times.', 25],
    ["The picture's edges", "Reach out past the left edge of the front camera's picture and back, then the right.", 15],
    ["The picture's edges", 'Reach up past the top of the picture and back.', 10],
    ["The picture's edges", 'Lean forward close to the front camera, then sit back.', 10],
    ["The picture's edges", 'Lean left, then right, so your shoulder nears the edge.', 12],
    ["The picture's edges", 'Drop one hand out of the bottom of the picture while the other waves, then swap.', 15],
    ['Normal streaming', "Stream as you normally would: talk, react, drink, type. Don't think about the cameras.", 240],
    ['End', 'Look at the front camera and clap three times, sharply.', 8],
];

const MOVES = Object.freeze(RAW.map(([group, text, s], i) => Object.freeze({ n: i + 1, group, text, s })));

module.exports = { MOVES_ID, MOVES };
