'use strict';
// The app icon is a code asset; RHMI launcher resources are 140 x 140 pixels.
const fs = require('fs'), path = require('path');
const Canvas = require('../kit/runtime/canvas').Canvas;
const scale = 92 / 256, pad = 24;
const icon = new Canvas(140, 140);
icon.roundRect(pad, pad, 92, 92, 54 * scale, '#0077ff');
icon.convex([[94, 61], [94, 195], [204, 128]].map(p => p.map(v => pad + v * scale)), '#ffffff');
icon.fillRect(pad + 42 * scale, pad + 74 * scale, 17 * scale, 108 * scale, '#ffffff');
fs.writeFileSync(path.join(__dirname, '../apps/maga_vkvideo/icon.png'), icon.png(9));
