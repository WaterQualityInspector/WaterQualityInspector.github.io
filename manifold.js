// An outlined, sunlit room with one iridescent cubic tree and pieces of other gravity, ray-marched from a signed distance field.
// No libraries: one full-screen WebGL shader, rendered only when the camera moves.
(function () {
    'use strict';

    const canvas = document.getElementById('world');
    // Android's address bar is on top and pushes the page down as it slides in. Pinned to the
    // bottom of the screen, the background stays put and the bar just covers its top edge.
    if (canvas && /Android/i.test(navigator.userAgent)) canvas.style.top = 'auto';
    const gl = canvas && canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: true });   // no WebGL on the CPU: the flat background is kinder
    if (!gl) {
        document.documentElement.classList.add('no-webgl');
        return;
    }

    // Reduced motion is the default where the system asks for it; the Motion button turns it back on (remembered).
    let motionOn = false;
    try { motionOn = localStorage.getItem('motion') === 'on'; } catch (e) {}
    let reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches && !motionOn;
    const coarse = matchMedia('(pointer: coarse)').matches;
    // Phones and tablets: fewer steps, samples and leaves, a lower resolution and half the frame rate.
    const lite = coarse;
    const LEAVES = lite ? 20 : 40;
    const STEPS = lite ? 56 : 96;

    const VERT = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.0,1.0);}';

    // Shared by the finish pass and the upscale pass: ordered dither, and a soft upscale of a smaller frame.
    const SHARED = `
float bayer2(vec2 a) { a = floor(a); return fract(a.x * 0.5 + a.y * a.y * 0.75); }
float bayer8(vec2 a) { return (bayer2(0.25 * a) * 0.25 + bayer2(0.5 * a)) * 0.25 + bayer2(a); }
vec3 dither(vec3 c, float cell) { return floor(c * DITHER + bayer8(gl_FragCoord.xy / max(1.0, floor(cell + 0.5)))) / DITHER; }   // whole-pixel cells keep the pattern regular
vec3 softUp(sampler2D s, vec2 uv, vec2 res) {   // four bilinear taps a texel apart: smooth, a little blurred
    vec2 e = 1.0 / res;
    return 0.25 * (texture2D(s, uv + e).rgb + texture2D(s, uv - e).rgb + texture2D(s, uv + vec2(e.x, -e.y)).rgb + texture2D(s, uv - vec2(e.x, -e.y)).rgb);
}
// The look while the view moves or sharpens, so it reads as a style: a coarser print of the soft frame,
// with half the color levels' worth of dither on cells twice the size, and red and blue a little out of
// register toward the edges. Settling refines it into the fine print.
vec3 softLook(sampler2D s, vec2 uv, vec2 res, float cell) {
    vec3 c = softUp(s, uv, res / 1.4);   // taps a little wider than the plain upscale: softer stair-steps
    vec2 f = (uv - 0.5) * 4.0 / res;   // the fringe: about two texels at the screen's edge
    c.r = mix(c.r, texture2D(s, uv + f).r, 0.8);
    c.b = mix(c.b, texture2D(s, uv - f).b, 0.8);
    float lv = floor(DITHER * 0.6);
    return floor(c * lv + bayer8(gl_FragCoord.xy / (2.0 * max(1.0, floor(cell + 0.5))))) / lv;
}`;
    const FRAG = (pass) => `
precision highp float;
#define PASS ${pass}           // 0: all in one; phones: 1 = the room into a texture, 2 = leaves and finish on top
uniform vec2 uRes;
uniform vec3 uPos, uTgt;
uniform float uRoll, uHue, uTime, uCell;   // uCell: render pixels per CSS pixel; lines, halos and dither keep their on-screen size
uniform vec3 uTree;         // where the main tree stands (wide screens move it toward the window)
uniform vec3 uSkyTop, uSkyLow, uInk;
#if PASS == 2
uniform sampler2D uScene, uSharp, uHist;   // the room from pass 1: rough, newest sharp, and the sharp frame to reuse
uniform float uBlend, uHistOk;            // 1: show the newest sharp frame as is; whether there is a sharp frame to reuse
uniform float uHistFade;                  // how far the reused frame has faded into the live rough room's colors
uniform vec3 uHPos, uHTgt;                // the camera the reused frame was drawn from
uniform float uHRoll;
uniform vec2 uRough;                      // rough frame size, to read its depth texel by texel
uniform vec3 uPPos, uPTgt;                // the camera of the last frame shown, for motion blur
uniform float uPRoll;
uniform sampler2D uSoft;                  // the half-size frame shown while the view moves or sharpens
uniform vec2 uSoftRes;
uniform float uSoftMix, uDither;          // how much of it to show over this one; 0 while drawing it (the upscale pass dithers)
#endif

#define STEPS ${STEPS}
#define TSHADOW ${lite ? 10 : 18}       // tree shadow steps
#define TSHADOW_MIN ${lite ? '2.0' : '1.2'}
#define SHAFTS ${lite ? 7 : 14}         // light shaft samples
#define LEAVES ${LEAVES}
#define DITHER ${lite ? '8.0' : '4.0'}         // color levels per channel
uniform vec4 uLeafA[LEAVES], uLeafB[LEAVES];   // per leaf, from the page: position, halo; turn angles, color offset, fade
${lite ? '#define CLUT_SHADOW(x) 1.0' : '#define CLUT_SHADOW(x) clutShadow(x)'}
#define FAR 900.0
#define FOCAL (0.58 + 0.12 * clamp((uRes.x / uRes.y - 0.45) / 0.35, 0.0, 1.0) + 0.15 * clamp((uRes.x / uRes.y - 0.8) / 0.7, 0.0, 1.0))
#define TREE_SCALE 2.6
#define MINI 1.7              // the upside-down tree on the ceiling
#define MINI_AT vec3(70.0, RH, -110.0)
#define RX 140.0            // room half width; the glass wall is at x = -RX
#define RZ 170.0            // room half depth
#define RH 160.0            // ceiling height
#define GRID 24.0           // glass wall mullion spacing
#define SUN vec3(-0.7778, 0.4687, -0.4188)  // toward a low sun, outside the glass wall and behind the tree

float dRoom, dMull, dTree, dLeaf, dPlinth, dOdd, dOut, dClut;
vec3 gInv;     // 1 / direction of the ray being marched (every map() call is on that ray)
float gMini;                // 1 where the small upside-down tree is the nearer tree

float box(vec3 p, vec3 b) {
    vec3 q = abs(p) - b;
    return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}

vec3 hash3(float n) {
    return fract(sin(n * vec3(12.9898, 78.233, 37.719)) * 43758.5453);
}

float hash1(vec3 n) {
    return fract(sin(dot(n, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
}

// Stair-stepped branching tree: each level splits in two and turns 90 degrees.
// Every branch gets its own id, which jitters its length and scatters its cubes.
// lean: the small hanging tree, far at the back, gets fewer canopy cubes (2 per joint, 3 per tip).
// skip: each cube cluster lies inside a box (worst case over the hash, checked in JS). Farther than skip
// from that box, or farther than a cube already found, the box's distance stands in for the cluster's.
float tree(vec3 p, bool lean, float skip) {
    dTree = box(p - vec3(0.0, 6.0, 0.0), vec3(0.8, 6.0, 0.8));
    dLeaf = 1e9;
    vec3 q = p - vec3(0.0, 12.0, 0.0);
    float a = 9.5, h = 4.0, w = 0.9, s = 3.4, id = 1.0, pA = 1e3, pB = 1e3, sib = 1e9, clip = 1e9;
    for (int i = 0; i < 4; i++) {
        // The mirrored sibling branch is not evaluated, but it lies past this plane inside this box.
        float sx = 3.75 * a + 2.4 * s, sy = 6.25 * h + 2.9 * s + 1.4 * w;
        sib = min(sib, box(vec3(abs(q.x) + sx * 0.5, q.y - (sy - w) * 0.5, q.z), vec3(sx * 0.5, (sy + w) * 0.5, 2.55 * a + 2.4 * s)) + 0.7);
        clip = min(clip, abs(q.x));
        id = id * 2.0 + step(0.0, q.x);
        q.x = abs(q.x);
        vec3 r = hash3(id + float(i) * 17.0);
        float al = a * (0.8 + 0.4 * r.x);
        // Climb: +-30% at the trunk's split, wider each level after (to +-90%), so neighboring clusters sit
        // at different heights. The sibling bound above allows 6.25 h; the most this can reach is about 4.6 h.
        float hl = h * (1.0 + (0.6 + 0.4 * float(i)) * (r.y - 0.5));
        // Each branch climbs in two stair steps: out, up, out, up.
        dTree = min(dTree, box(q - vec3(al * 0.25, 0.0, 0.0), vec3(al * 0.25 + w, w, w)));
        dTree = min(dTree, box(q - vec3(al * 0.5, hl * 0.25, 0.0), vec3(w, hl * 0.25 + w, w)));
        dTree = min(dTree, box(q - vec3(al * 0.75, hl * 0.5, 0.0), vec3(al * 0.25 + w, w, w)));
        dTree = min(dTree, box(q - vec3(al, hl * 0.75, 0.0), vec3(w, hl * 0.25 + w, w)));
        q -= vec3(al, hl, 0.0);
        if (i > 1) {
            float R = 3.22 * s;
            vec3 lo = vec3(max(-R, -0.95 * al), 1.4 * w, max(-R, -0.95 * pA));
            vec3 hi = vec3(max(R, 3.9 * s - 0.95 * al), 2.77 * s + 1.4 * w, max(R, 3.9 * s - 0.95 * pA));
            float bc = box(q - (lo + hi) * 0.5, (hi - lo) * 0.5);
            if (bc > min(skip, dLeaf)) dLeaf = min(dLeaf, bc);
            else for (int j = 0; j < 4; j++) {
                if (lean && j > 1) break;
                vec3 c = hash3(id * 3.1 + float(j) * 5.7 + float(i));
                // k trades size for reach: big cubes sit in the middle, small ones poke out past them,
                // so the cluster's outer surface steps in and out instead of showing a few flat faces.
                float k = fract(c.x * 31.7 + c.z * 17.3);
                vec3 sz = s * 1.25 * (1.3 - 0.6 * k) * vec3(0.6 + 0.6 * c.z, 0.45 + 0.4 * c.x, 0.6 + 0.6 * c.y);
                vec3 off = (c - 0.5) * s * (0.55 + k) * vec3(2.8, 1.3, 2.8);
                off.x = max(off.x, sz.x - al * 0.95);
                off.z = max(off.z, sz.z - pA * 0.95);
                off.y = max(off.y, sz.y + w * 1.4);
                dLeaf = min(dLeaf, box(q - off, sz));
            }
        }
        pB = pA; pA = al;
        q = q.zyx;
        a *= 0.68; h *= 0.8; w *= 0.72; s *= 0.82;
    }
    float R = 2.83 * s;
    vec3 lo = vec3(max(-R, -0.95 * pB), -2.8 * s, max(-R, -0.95 * pA));
    vec3 hi = vec3(max(R, 4.55 * s - 0.95 * pB), 4.8 * s, max(R, 4.55 * s - 0.95 * pA));
    float bc = box(q - (lo + hi) * 0.5, (hi - lo) * 0.5);
    if (bc > min(skip, dLeaf)) dLeaf = min(dLeaf, bc);
    else for (int j = 0; j < 5; j++) {
        if (lean && j > 2) break;
        vec3 c = hash3(id * 7.3 + float(j) * 2.9);
        float k = fract(c.x * 31.7 + c.z * 17.3);   // size for reach, as in the joint clusters
        vec3 sz = s * 1.25 * (1.3 - 0.6 * k) * (0.8 + 0.6 * c.yzx);
        vec3 off = vec3(c.x - 0.5, c.y * 1.6 - 0.45, c.z - 0.5) * s * 2.0 * (0.55 + k);   // tip clusters lower or higher
        off.x = max(off.x, sz.x - pB * 0.95);
        off.z = max(off.z, sz.z - pA * 0.95);
        dLeaf = min(dLeaf, box(q - off, sz));
    }
    // Cubes are cut flat where they cross a split plane; telling the inside about that cut
    // lets an overshooting ray settle on the cut face instead of bouncing across the plane.
    dLeaf = max(dLeaf, -clip);
    return min(min(dTree, dLeaf), sib);
}

mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }

// Outside: an endless lattice of cells, some holding one slowly tumbling shape: a block, a plate,
// a long beam, an octahedron or a square frame. Every shape fits in a sphere of radius 60, so it
// keeps 15 units clear of its 150-unit cell, so stepping to where the ray leaves the cell, plus 8,
// never reaches a shape in the next one. Measured along the ray, an empty cell is one step even for
// rays skimming a cell wall (with a plain distance bound they starve near the horizon).
float outside(vec3 p) {
    vec3 P = vec3(150.0);
    vec3 id = floor(p / P + 0.5);
    vec3 q = p - id * P;
    vec3 b = (sign(gInv) * P * 0.5 - q) * gInv;
    float bd = min(b.x, min(b.y, b.z)) + 8.0;
    float h = hash1(id);
    if (h < 0.45) return bd;
    vec3 r = fract(h * vec3(7.1, 13.3, 3.7));
    // A slow tumble, each shape at its own pace (rotation keeps it inside its sphere).
    vec3 a = fract(h * vec3(17.9, 5.3, 11.1)) * 6.2832 + uTime * (0.03 + 0.05 * r.zxy);
    q.xz = rot(a.x) * q.xz;
    q.yz = rot(a.y) * q.yz;
    q.xy = rot(a.z) * q.xy;
    float kind = fract(h * 23.7);
    float d;
    if (kind < 0.3) d = box(q, vec3(10.0) + 18.0 * r);                                       // block
    else if (kind < 0.5) d = box(q, vec3(18.0 + 14.0 * r.x, 1.5, 18.0 + 14.0 * r.z));        // plate
    else if (kind < 0.7) d = box(q, vec3(3.0 + 2.0 * r.x, 32.0 + 20.0 * r.y, 3.0 + 2.0 * r.z)); // beam
    else if (kind < 0.85) d = (abs(q.x) + abs(q.y) + abs(q.z) - 22.0 - 20.0 * r.y) * 0.57735;  // octahedron
    else {                                                                                   // square frame
        float s = 20.0 + 12.0 * r.x;
        d = max(box(q, vec3(s, s, 2.5)), -box(q, vec3(s - 4.0, s - 4.0, 4.0)));
    }
    return min(d, bd);
}

float plinth(vec3 q) {
    return min(min(box(q - vec3(0.0, 0.5, 0.0), vec3(4.3, 0.5, 4.3)),
                   box(q - vec3(0.0, 1.5, 0.0), vec3(3.2, 0.5, 3.2))),
               box(q - vec3(0.0, 2.5, 0.0), vec3(2.2, 0.5, 2.2)));
}

// Clutter on the floor: in some cells of a 26-unit grid, a block, sometimes with a smaller one on top.
// Blocks stay 2 units inside their cell and below y = 5, well under the camera, so the larger of the
// two bounds is a safe step: rays skimming above the blocks still take long strides.
float clutter(vec3 p) {
    float top = p.y - 5.0;
    if (top > 15.0) return top;
    vec2 id = floor(p.xz / 26.0 + 0.5);
    vec2 q = p.xz - id * 26.0;
    float bd = max(top, 15.0 - max(abs(q.x), abs(q.y)));
    vec2 cc = id * 26.0;
    vec3 h = hash3(id.x * 17.0 + id.y * 131.0 + 3.0);
    // Empty cells, and none by the plinth, near the cameras or against the walls.
    if (h.x < 0.68 || max(abs(cc.x - uTree.x), abs(cc.y - uTree.z)) < 32.0 || cc.y > 85.0 || abs(cc.x) > 128.0 || cc.y < -150.0)
        return bd;
    vec3 s = vec3(0.8 + 1.8 * h.y, 0.5 + 0.9 * h.z, 0.8 + 1.8 * fract(h.y * 7.3));
    vec2 o = (fract(h.yz * 13.7) - 0.5) * (2.0 * (11.0 - max(s.x, s.z)));
    vec3 r = vec3(q.x - o.x, p.y - s.y, q.y - o.y);
    float d = box(r, s);
    if (fract(h.x * 9.1) > 0.5) {
        vec3 s2 = s * vec3(0.55, 0.6, 0.55);
        d = min(d, box(r - vec3(s.x - s2.x, s.y + s2.y, 0.0), s2));
    }
    return min(d, bd);
}

float map(vec3 p) {
    // The room: a hollow box whose left wall is an open grid of glass panes.
    vec3 c = vec3(0.0, RH * 0.5, 0.0);
    float inner = box(p - c, vec3(RX, RH * 0.5, RZ));
    float outer = box(p - c, vec3(RX + 4.0, RH * 0.5 + 4.0, RZ + 4.0));
    float room = max(outer, -inner);
    room = max(room, -box(p - vec3(-RX - 2.0, RH * 0.5, 0.0), vec3(4.0, RH * 0.5, RZ)));    // glass wall opening
    room = max(room, -box(p - vec3(55.0, 45.0, -RZ - 2.0), vec3(13.0, 45.0, 4.0)));        // a door out the back
    room = max(room, -box(p - vec3(-70.0, RH + 2.0, -95.0), vec3(13.0, 4.0, 26.0)));       // and one in the ceiling
    dRoom = room;
    // Bounds first, details only up close: these run at every step of every ray.
    dMull = box(p - vec3(-RX - 1.0, RH * 0.5, 0.0), vec3(2.0, RH * 0.5, RZ));
    if (dMull < 2.0) {
        vec2 g = abs(mod(p.yz + GRID * 0.5, GRID) - GRID * 0.5);
        vec2 g2 = abs(mod(p.yz + 1.5 * GRID, 3.0 * GRID) - 1.5 * GRID);
        float bars = min(max(abs(p.x + RX + 1.0) - 0.8, min(g.x, g.y) - 0.5),
                         max(abs(p.x + RX + 1.0) - 2.0, min(g2.x, g2.y) - 1.4));
        dMull = max(bars, dMull);
    }

    // Other gravity: stepped tiers hanging point-down from the ceiling over the tree.
    float bbZ = box(p - uTree - vec3(0.0, RH - 18.0, 0.0), vec3(45.0, 19.0, 57.0));
    float odd = bbZ;
    if (bbZ < 4.0) {
        odd = 1e9;
        for (int k = 0; k < 6; k++) {
            float fk = float(k);
            odd = min(odd, box(p - uTree - vec3(0.0, RH - (fk + 0.5) * 6.0, 0.0), vec3(44.0 - 7.0 * fk, 3.0, 56.0 - 9.0 * fk)));
        }
    }
    dOdd = odd;

    // The tree on its stepped plinth, and a small copy hanging upside down from the ceiling.
    // Only the nearer one is evaluated (a second tree() here would double the shader); the other
    // counts as its box, worst case over any hash values. The two boxes never overlap.
    vec3 rs = ((p - uTree) / TREE_SCALE).zyx;      // widest spread runs along the room
    vec3 gm = p - MINI_AT;
    gm.y = -gm.y;
    vec3 gs = (gm / MINI).zyx;
    dPlinth = min(box(rs - vec3(0.0, 1.5, 0.0), vec3(4.3, 1.5, 4.3)) * TREE_SCALE,
                  box(gs - vec3(0.0, 1.5, 0.0), vec3(4.3, 1.5, 4.3)) * MINI);
    if (dPlinth < 2.0) dPlinth = min(plinth(rs) * TREE_SCALE, plinth(gs) * MINI);
    float bM = box(rs - vec3(0.0, 17.8, 0.0), vec3(24.5, 16.5, 18.0)) * TREE_SCALE;
    float bG = box(gs - vec3(0.0, 17.8, 0.0), vec3(24.5, 16.5, 18.0)) * MINI;
    bool inG = bG < bM;
    gMini = inG ? 1.0 : 0.0;
    float tr = min(bM, bG);
    dTree = 1e9; dLeaf = 1e9;
    if (tr < 4.0) {
        float sc = inG ? MINI : TREE_SCALE;
        tr = tree((inG ? gs : rs) - vec3(0.0, 1.0, 0.0), inG, 1.0) * sc;   // exact within creaseAt's probes (<= 0.9 here)
        dTree *= sc;
        dLeaf *= sc;
    }
    tr = min(tr, max(bM, bG));

    // The outside lattice starts 30 units beyond the room's shell.
    dOut = 30.0 - outer;
    if (outer > 0.0) dOut = max(outside(p), dOut);
    dClut = max(clutter(p), inner);      // clutter is only indoors: outside, take long strides
    return min(min(min(room, dMull), min(tr, dPlinth)), min(min(odd, dClut), dOut));
}

// Sunlight through the glass wall: where does the ray toward the sun cross the wall, and is
// that point inside the window and clear of the mullions? All analytic, no marching.
float sunLit(vec3 p) {
    if (p.x < -RX) return 1.0;
    float s = (-RX - p.x) / SUN.x;
    vec2 w = vec2(p.y, p.z) + vec2(SUN.y, SUN.z) * s;
    float inWin = step(0.0, w.x) * step(w.x, RH) * step(abs(w.y), RZ);
    float pen = 0.3 + s * 0.006;
    vec2 g = abs(mod(w + GRID * 0.5, GRID) - GRID * 0.5);
    vec2 g2 = abs(mod(w + 1.5 * GRID, 3.0 * GRID) - 1.5 * GRID);
    float bars = mix(0.6, 1.0, smoothstep(0.5, 0.5 + pen, min(g.x, g.y)));
    bars *= mix(0.3, 1.0, smoothstep(1.4, 1.4 + pen, min(g2.x, g2.y)));
    return inWin * bars;
}

// Light in the air: like sunLit, but some panes pour in stronger beams than others, so the haze
// breaks into separate shafts. Only used for the glow in the air, never for surfaces.
float sunAir(vec3 p) {
    float s = (-RX - p.x) / SUN.x;
    vec2 w = vec2(p.y, p.z) + vec2(SUN.y, SUN.z) * s;
    if (w.x < 0.0 || w.x > RH || abs(w.y) > RZ) return 0.0;
    float h = hash1(vec3(floor(w / GRID + 0.5), 5.0));
    vec2 g = abs(fract(w / GRID + 0.5) - 0.5) * GRID;
    return smoothstep(0.6, 2.5, min(g.x, g.y)) * (0.04 + 0.96 * smoothstep(0.72, 0.88, h));
}

// Soft shadow of the tree only, marched just where the sun ray passes through the tree's box.
float treeShadow(vec3 p) {
    vec3 c = uTree + vec3(0.0, 46.3, 0.0), h = vec3(46.8, 42.9, 63.7);
    vec3 inv = 1.0 / SUN;
    vec3 tA = (c - h - p) * inv, tB = (c + h - p) * inv;
    vec3 tn = min(tA, tB), tf = max(tA, tB);
    float t0 = max(max(max(tn.x, tn.y), tn.z), 0.5), t1 = min(min(tf.x, tf.y), tf.z);
    if (t1 < t0) return 1.0;
    float res = 1.0, t = t0;
    for (int i = 0; i < TSHADOW; i++) {
        vec3 rs = ((p + SUN * t - uTree) / TREE_SCALE).zyx;
        // A box at least 16 away and past t / 14 changes neither the step (capped at 16) nor res (14 d / t >= 1).
        float d = tree(rs - vec3(0.0, 1.0, 0.0), false, max(16.0, t / 14.0) / TREE_SCALE) * TREE_SCALE;
        res = min(res, 14.0 * d / t);
        t += clamp(d, TSHADOW_MIN, 16.0);
        if (res < 0.02 || t > t1) break;
    }
    return clamp(res, 0.0, 1.0);
}

// Blocks are low, so their shadows are short: a few steps of the clutter field, near the floor only.
float clutShadow(vec3 p) {
    if (p.y > 5.0) return 1.0;
    float res = 1.0, t = 0.3;
    for (int i = 0; i < 10; i++) {
        float d = clutter(p + SUN * t);
        res = min(res, 10.0 * d / t);
        t += clamp(d, 0.3, 3.0);
        if (res < 0.02 || t > 16.0) break;
    }
    return clamp(res, 0.0, 1.0);
}

// Creases show up as a non-zero Laplacian of the distance field; flat faces have none.
// The same six probes, about one pixel apart, also give the normal.
float creaseAt(vec3 p, float t, out vec3 n) {
    float e = clamp(t * max(uCell, 1.0) / (uRes.y * FOCAL), 0.003, 1.5);
    // A loop, not six calls: every map() call site inlines the whole scene, which phones choke on.
    vec3 g = vec3(0.0);
    float sum = 0.0;
    for (int i = 0; i < 6; i++) {
        vec3 ax = i < 2 ? vec3(1.0, 0.0, 0.0) : i < 4 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
        float sg = (i == 0 || i == 2 || i == 4) ? 1.0 : -1.0;
        float v = map(p + ax * (e * sg));
        g += ax * (v * sg);
        sum += v;
    }
    n = normalize(g);
    float lap = sum - 6.0 * map(p);      // last, so the scene globals describe p itself
    return abs(lap) / e;          // 2 on an edge, falling to 0 one probe away
}
// Thin-film style iridescence: a cosine palette driven by optical path length.
vec3 irid(float x) {
    return 0.5 + 0.5 * cos(6.28318 * (x + vec3(0.0, 0.33, 0.67)));
}

// Cyan, blue, magenta, green: the saturated sweep used for the tree canopy.
vec3 leafCol(float x) {
    float s = fract(x) * 4.0;
    vec3 c0 = vec3(0.1, 0.97, 0.88), c1 = vec3(0.25, 0.6, 1.0);
    vec3 c2 = vec3(0.97, 0.3, 0.92), c3 = vec3(0.4, 1.0, 0.6);
    if (s < 1.0) return mix(c0, c1, smoothstep(0.0, 1.0, s));
    if (s < 2.0) return mix(c1, c2, smoothstep(1.0, 2.0, s));
    if (s < 3.0) return mix(c2, c3, smoothstep(2.0, 3.0, s));
    return mix(c3, c0, smoothstep(3.0, 4.0, s));
}

vec3 sky(vec3 rd) {
    float h = clamp(0.45 * rd.y - 0.5 * rd.x + 0.1, 0.0, 1.0);
    vec3 c = mix(uSkyLow, uSkyTop, min(1.0, h * h * 1.3));
    vec3 sheen = irid(rd.y * 1.2 + rd.x * 0.5 + uTime * 0.04);
    return mix(c, c * 0.85 + sheen * 0.2, 0.08);
}

// Ordered (Bayer) dither threshold, 8x8, in [0, 1), and the soft upscale.
${SHARED}

// Distance in 8 bits as 40 / (t + 40): even steps in parallax, so a frame warped to a nearby view stays exact.
float packT(float t) { return t < FAR - 1.0 ? 40.0 / (t + 40.0) : 0.0; }
float unpackT(float a) { return a < 0.002 ? 1e5 : 40.0 / a - 40.0; }

void basis(vec3 pos, vec3 tgt, float roll, out vec3 fw, out vec3 r2, out vec3 u2) {
    fw = normalize(tgt - pos);
    vec3 rt = normalize(cross(fw, vec3(0.0, 1.0, 0.0)));
    vec3 up = cross(rt, fw);
    r2 = rt * cos(roll) + up * sin(roll);
    u2 = up * cos(roll) - rt * sin(roll);
}
// Pixel where direction d (from a camera) lands, and the ray through a pixel: main()'s lens, both ways.
vec2 toPixel(vec3 d, vec3 fw, vec3 r2, vec3 u2) {
    float scr = min(uRes.y, max(uRes.x, uRes.y * 0.75));
    vec2 lens = vec2(dot(d, r2), dot(d, u2)) * FOCAL / max(dot(d, fw), 1e-4);
    return (lens - vec2(0.1 * uRes.x / scr, 0.0)) * scr + 0.5 * uRes;
}
vec3 toRay(vec2 p, vec3 fw, vec3 r2, vec3 u2) {
    float scr = min(uRes.y, max(uRes.x, uRes.y * 0.75));
    vec2 lens = (p - 0.5 * uRes) / scr + vec2(0.1 * uRes.x / scr, 0.0);
    return normalize(lens.x * r2 + lens.y * u2 + FOCAL * fw);
}

void main() {
    // Portrait screens get a wider horizontal view so the scene still fits.
    float scr = min(uRes.y, max(uRes.x, uRes.y * 0.75));
    vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / scr;
    // Shifted lens like an architectural camera: off-center framing, verticals stay straight.
    vec2 lens = uv + vec2(0.1 * uRes.x / scr, 0.0);
    vec3 fw = normalize(uTgt - uPos);
    vec3 rt = normalize(cross(fw, vec3(0.0, 1.0, 0.0)));
    vec3 up = cross(rt, fw);
    float cr = cos(uRoll), sr = sin(uRoll);
    vec3 r2 = rt * cr + up * sr;
    vec3 u2 = up * cr - rt * sr;
    vec3 rd = normalize(lens.x * r2 + lens.y * u2 + FOCAL * fw);
    vec3 ro = uPos;

    float px = max(uCell, 1.0) * 0.9 * length(vec3(lens, FOCAL)) / (scr * FOCAL);   // about one CSS pixel, as an angle
#if PASS != 2
    float t = 0.05, d = 1e9, prevD = 1e9, prevT = 0.0, minR = 1e9, tGraze = FAR;
    bool hit = false;
    gInv = 1.0 / (rd + 1e-6);
    for (int i = 0; i < STEPS; i++) {
        d = map(ro + rd * t);
        if (d > prevD && prevT > 0.3) {               // passed a local minimum: the ray grazed something
            float r = prevD / prevT;
            if (r < minR) { minR = r; tGraze = prevT; }
        }
        prevD = d; prevT = t;
        if (abs(d) < 0.0005 * t) { hit = true; break; }
        t += d * 0.9;                                 // a negative d backs out of an overshoot
        if (t > FAR) break;
    }
    // Where the ray leaves the room: only the part of it outside gets hazed.
    vec3 rc = ro - vec3(0.0, RH * 0.5, 0.0);
    vec3 inv = gInv;
    vec3 tA = (vec3(-RX, -RH * 0.5, -RZ) - rc) * inv, tB = (vec3(RX, RH * 0.5, RZ) - rc) * inv;
    float tExit = min(min(max(tA.x, tB.x), max(tA.y, tB.y)), max(tA.z, tB.z));
    // Out of steps inside the room (rays skimming the floor toward a far wall): the room is a box,
    // so jump to where the ray leaves it, which is a floor or wall unless it is an opening.
    if (!hit && t < tExit) {
        t = tExit - 0.01;
        d = map(ro + rd * t);
        hit = d < 0.5;
    }
    // Out of steps while still close to a surface: shade it rather than punch a hole to the sky.
    if (!hit && t < FAR && d < 0.02 * t) hit = true;


    vec3 amb = mix(uInk * 1.8, uSkyTop, 0.12);                 // indoor shade: deep, slightly warm indigo
    vec3 sunC = mix(uSkyTop, vec3(1.0), 0.45) * 1.35;
    vec3 col;
    float solid = 0.0, fog = 0.0;
    if (hit) {
        vec3 p = ro + rd * t;
        vec3 n;
        float crease = creaseAt(p, t, n);
        float m = min(min(min(dRoom, dMull), min(dTree, dLeaf)), min(min(dPlinth, dOdd), min(dOut, dClut)));
        // Pick the material before the shadow march, which overwrites dTree and dLeaf.
        float mat = m == dLeaf ? 1.0 : m == dTree ? 2.0 : m == dMull ? 3.0 : m == dPlinth ? 4.0 :
                    m == dOdd ? 5.0 : m == dOut ? 6.0 : m == dClut ? 8.0 : 0.0;
        // Hairline outlines on the clutter and the hanging tree; the main tree keeps its bolder line.
        bool thin = mat == 8.0 || (gMini > 0.5 && (mat == 1.0 || mat == 2.0)) || (mat == 4.0 && p.y > 80.0);
        float edge = thin ? smoothstep(0.8, 1.5, crease) * 0.7 : smoothstep(0.08, 0.35, crease);
        float cosT = clamp(dot(-rd, n), 0.0, 1.0);
        float fres = pow(1.0 - cosT, 2.0);
        float film = 1.0 - cosT;          // thin film: the hue follows the viewing angle
        float lit = sunLit(p) * max(dot(n, SUN), 0.0);
        float nearC = clutter(p + n * 0.5);
        if (lit > 0.001 && mat != 6.0) lit *= treeShadow(p + n * 0.6) * CLUT_SHADOW(p + n * 0.6);
        // Light through the glass carries a faint rainbow, like a thin film on the panes.
        vec3 sun = sunC * lit * mix(vec3(1.0), irid(dot(p, vec3(0.004, 0.006, 0.003)) + uHue), 0.12);
        float nearWin = 0.85 + 0.45 * exp(-(p.x + RX) / 140.0);
        if (mat == 1.0) {
            vec3 lc = leafCol(uHue + gMini * 0.4 + dot(p, vec3(0.008, 0.012, 0.005)) + 2.2 * film
                              + 0.15 * dot(n, vec3(0.6, 0.3, -0.5)) + uTime * 0.02);
            col = lc * (0.8 + 0.5 * lit) + irid(uHue + 3.0 * film + 0.3) * fres * 0.45;   // rainbow sheen at grazing angles
            edge *= 0.7;
        } else if (mat == 2.0) {
            col = mix(vec3(0.72, 0.7, 0.8), irid(uHue + 0.3 + gMini * 0.3 + 2.5 * film), 0.4 + gMini * 0.15) * (amb * 1.6 + sun * 0.8)
                + irid(uHue + 2.8 * film) * fres * 0.15;
        } else if (mat == 3.0) {
            col = uInk * 1.3 + sun * 0.08;
        } else if (mat == 4.0) {
            col = vec3(0.9, 0.88, 0.92) * (amb * 1.3 * nearWin + sun);
        } else if (mat == 5.0) {
            // Surfaces of another gravity carry their own color, as if lit from their own sky.
            vec3 alb = mix(vec3(0.92), irid(uHue + 0.55 + p.y * 0.006 + p.z * 0.004 + 2.4 * film), 0.8);
            col = alb * (amb * 1.4 + 0.3 + sun) + irid(uHue + 3.0 * film) * fres * 0.25;
        } else if (mat == 8.0) {
            vec3 hc = hash3(dot(floor(p.xz / 26.0 + 0.5), vec2(17.0, 131.0)) + 3.0);
            vec3 alb = mix(vec3(0.9, 0.88, 0.94), irid(uHue + hc.z * 2.0 + p.y * 0.02), 0.18 + 0.3 * step(0.8, hc.y));
            col = alb * (amb * 1.3 * nearWin + sun);
        } else if (mat == 6.0) {
            col = mix(mix(uSkyLow, vec3(1.0), 0.5), irid(uHue + dot(n, vec3(0.3, 0.5, 0.2))), 0.12) * (0.72 + 0.35 * max(dot(n, SUN), 0.0));
        } else {
            vec3 alb = n.y > 0.5 ? vec3(0.97, 0.86, 0.84) : n.y < -0.5 ? vec3(0.62, 0.6, 0.76) : vec3(0.7, 0.72, 0.86);
            col = alb * (amb * nearWin + sun);
            if (n.y > 0.5) col *= 0.55 + 0.45 * smoothstep(0.0, 5.0, nearC);   // contact shadow by the blocks
        }
        if (mat == 6.0 || t > tExit + 1.0) {
            fog = 1.0 - exp(-pow(max(t - tExit, 0.0) * 0.0032, 2.0));
            fog = max(fog, smoothstep(FAR * 0.6, FAR, t));
            col = mix(col, sky(rd), fog);
        } else {
            col = mix(col, amb * 1.3, (1.0 - exp(-t * 0.0012)) * 0.6);   // a little indoor depth haze
        }
        solid = 1.0 - fog;
        col = mix(col, uInk * 0.5, edge * solid * 0.55);
    } else {
        col = sky(rd);
        t = FAR;
    }
    if (tGraze < t - 0.4) {
        float sil = smoothstep(px * 1.5, px * 0.4, minR);
        col = mix(col, uInk * 0.5, sil * 0.5 * (tGraze < tExit ? 1.0 : 0.4));
    }
    // Light shafts: where the view ray passes through sunlight from the window, the air glows.
    // Analytic window test at a few jittered points, no marching; strongest looking toward the sun.
    float tIn = min(t, tExit);
    float jit = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));   // even, low-grain noise
    float shaft = 0.0;
    for (int i = 0; i < SHAFTS; i++) shaft += sunAir(ro + rd * ((float(i) + jit) / float(SHAFTS) * tIn));
    shaft *= (1.0 - exp(-tIn * 0.003)) / float(SHAFTS);
    col += sunC * shaft * (0.3 + 0.7 * pow(max(dot(rd, SUN), 0.0), 6.0)) * (t > tExit ? 0.3 : 3.4);
#else
    vec2 suv = gl_FragCoord.xy / uRes;
    vec4 sc = texture2D(uScene, suv);
    sc.rgb = softUp(uScene, suv, uRough * 2.0);   // half-texel taps smooth the rough frame's blocks; depth (alpha) stays unblurred
    // While the view moves, reuse the last sharp frame: follow this pixel's ray to the surface that frame
    // saw, and keep its color if that surface lands back on this pixel and nothing nearer hides it.
    if (uHistOk > 0.5) {
        vec3 hf, hr, hu;
        basis(uHPos, uHTgt, uHRoll, hf, hr, hu);
        // Start from the nearest and the farthest surface the rough frame sees around here, nearer first:
        // its blurred depth at an edge would match neither side.
        vec2 c = (floor(suv * uRough - 0.5) + 0.5) / uRough, e = 1.0 / uRough;
        float a0 = texture2D(uScene, c).a, a1 = texture2D(uScene, c + vec2(e.x, 0.0)).a;
        float a2 = texture2D(uScene, c + vec2(0.0, e.y)).a, a3 = texture2D(uScene, c + e).a;
        float tNear = unpackT(max(max(a0, a1), max(a2, a3))), tFar = unpackT(min(min(a0, a1), min(a2, a3)));
        for (int s = 0; s < 2; s++) {
            float tc = s == 0 ? tNear : tFar;
            vec3 X = ro;
            vec4 hc = sc;
            bool inside = true;
            for (int k = 0; k < 2; k++) {
                vec3 d = ro + rd * tc - uHPos;
                vec2 hp = toPixel(d, hf, hr, hu);
                inside = inside && dot(d, hf) > 0.0 && hp.x > 0.0 && hp.y > 0.0 && hp.x < uRes.x && hp.y < uRes.y;
                hc = texture2D(uHist, hp / uRes);
                X = uHPos + toRay(hp, hf, hr, hu) * unpackT(hc.a);
                tc = max(dot(X - ro, rd), 0.0);
            }
            vec2 back = toPixel(X - ro, fw, r2, u2);
            if (inside && dot(X - ro, fw) > 0.0 && length(back - gl_FragCoord.xy) < 1.5 * max(uCell, 1.0)
                && tc < tFar * 1.15 + 3.0) { sc = vec4(mix(hc.rgb, sc.rgb, uHistFade), hc.a); break; }
        }
    }
    sc = mix(sc, texture2D(uSharp, suv), uBlend);
    // Motion blur: smear along this pixel's motion since the last frame. Fast moves look soft all over,
    // so the rough frame's patches blend in instead of standing out; slow ones stay crisp.
    {
        vec3 pf, pr, pu;
        basis(uPPos, uPTgt, uPRoll, pf, pr, pu);
        vec3 d = ro + rd * min(unpackT(sc.a), 1e4) - uPPos;
        vec2 vel = dot(d, pf) > 0.0 ? gl_FragCoord.xy - toPixel(d, pf, pr, pu) : vec2(0.0);
        float len = min(length(vel) * 0.75, 32.0);   // three quarters of a frame's motion; this pass runs at half size while moving
        if (len > 1.0) {
            vec2 st = normalize(vel) * len / uRes;
            vec3 bl = texture2D(uScene, suv - st * 0.5).rgb + texture2D(uScene, suv - st * 0.17).rgb
                    + texture2D(uScene, suv + st * 0.17).rgb + texture2D(uScene, suv + st * 0.5).rgb;
            sc.rgb = mix(sc.rgb, bl * 0.25, smoothstep(1.0, 8.0, len) * 0.95);
        }
    }
    vec3 col = sc.rgb * 2.0;
    float t = unpackT(sc.a);
#endif
#if PASS == 1
    gl_FragColor = vec4(col * 0.5, packT(t));
#else
    // Leaves fall upward: tiny cubes drift up through the room toward the ceiling. Each is an exact
    // ray-box hit in its own turning frame; its thin-film color shifts as it turns, it glints
    // when a face catches the sun, and a soft halo blooms around it.
    float tP = t, pa = 0.0;
    vec3 pc = vec3(0.0), glow = vec3(0.0);
    for (int i = 0; i < LEAVES; i++) {
        vec4 A = uLeafA[i], B = uLeafB[i];
        vec3 o = ro - A.xyz;
        float b = dot(o, rd);
        if (-b < 1.0 || -b > t) continue;
        float perp = dot(o, o) - b * b;
        float rg = 0.6 - b * px * 4.0;               // halo about four pixels wide at any distance
        if (perp > 12.0 * rg * rg) continue;          // neither halo nor cube reaches this pixel
        glow += leafCol(uHue + B.z * 0.6 + uTime * 0.25) * A.w * 0.45 * exp(-perp / (rg * rg));
        if (perp > 1.5 || -b > tP) continue;          // misses the cube's bounding sphere
        float a1 = B.x, a2 = B.y;
        mat2 ry = mat2(cos(a1), sin(a1), -sin(a1), cos(a1)), rx = mat2(cos(a2), sin(a2), -sin(a2), cos(a2));
        vec3 dd = rd;
        o.xz = ry * o.xz; dd.xz = ry * dd.xz;
        o.yz = rx * o.yz; dd.yz = rx * dd.yz;
        vec3 m = 1.0 / dd, nn = m * o, k = abs(m) * 0.7;
        vec3 t1 = -nn - k, t2 = -nn + k;
        float tN = max(max(t1.x, t1.y), t1.z), tF = min(min(t2.x, t2.y), t2.z);
        if (tN > tF || tN < 1.0 || tN > tP) continue;
        tP = tN;
        vec3 nl = -sign(dd) * step(t1.yzx, t1.xyz) * step(t1.zxy, t1.xyz);
        nl.yz = nl.yz * rx;              // back to world: the transpose undoes each turn
        nl.xz = nl.xz * ry;
        vec3 hl = abs(o + dd * tN);
        float mid = hl.x + hl.y + hl.z - max(hl.x, max(hl.y, hl.z)) - min(hl.x, min(hl.y, hl.z));
        pc = leafCol(uHue + B.z * 0.6 + uTime * 0.25 + dot(nl, rd) * 0.7 + nl.y * 0.25) * (0.85 + 0.35 * max(dot(nl, SUN), 0.0)) * 1.25;
        pc += pow(max(dot(reflect(rd, nl), SUN), 0.0), 12.0) * 1.2;
        pc = mix(pc, uInk * 0.5, smoothstep(0.86, 0.98, mid / 0.7) * 0.35);
        pa = B.w;
    }
    col = mix(col, pc, pa) + glow;
    // Bloom: a soft lift of everything already bright, mostly the sunlit floor and the canopy.
    col += max(col - 0.75, 0.0) * 0.45;
    col *= 1.0 - 0.06 * dot(uv, uv);
    // Split toning: shadows lean cool indigo, highlights warm peach.
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    col *= mix(vec3(0.93, 0.95, 1.08), vec3(1.06, 1.0, 0.92), smoothstep(0.1, 0.9, lum));
    // Ordered dither to a few levels per channel: gradients turn into a fine printed pattern.
#if PASS == 2
    // Drawing the soft frame: no dither (the upscale pass prints it). Otherwise fade out of the last soft frame.
    if (uDither > 0.5) col = mix(dither(col, uCell), softLook(uSoft, suv, uSoftRes, uCell), uSoftMix);
#else
    col = dither(col, uCell);
#endif
    gl_FragColor = vec4(col, 1.0);
#endif
}`;

    // Phones, while the view moves or sharpens: the finish pass draws a half-size frame and this spreads it
    // over the screen, softly, with the dither at full size.
    const BLIT = `
precision highp float;
#define DITHER 8.0
uniform sampler2D uSoft;
uniform vec2 uRes, uSoftRes;
uniform float uCell;
${SHARED}
void main() { gl_FragColor = vec4(softLook(uSoft, gl_FragCoord.xy / uRes, uSoftRes, uCell), 1.0); }`;

    function compile(type, src) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
    }

    // Phones run two passes: the room into a texture, redrawn only when the camera moves, and a cheap
    // pass on top of it every frame for the drifting leaves and the finish. Elsewhere one pass does all.
    function program(src) {
        const prog = gl.createProgram();
        gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
        gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, src));
        gl.bindAttribLocation(prog, 0, 'a');
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
        const U = { prog };
        ['uRes', 'uCell', 'uTree', 'uPos', 'uTgt', 'uRoll', 'uHue', 'uTime', 'uSkyTop', 'uSkyLow', 'uInk', 'uLeafA', 'uLeafB', 'uSharp', 'uBlend', 'uHist', 'uHistOk', 'uHistFade', 'uHPos', 'uHTgt', 'uHRoll', 'uRough', 'uPPos', 'uPTgt', 'uPRoll', 'uSoft', 'uSoftRes', 'uSoftMix', 'uDither'].forEach((n) => { U[n] = gl.getUniformLocation(prog, n); });
        return U;
    }
    let roomPass = null, finishPass, blitPass = null;
    try {
        if (lite) { roomPass = program(FRAG(1)); blitPass = program(BLIT); }
        finishPass = program(FRAG(lite ? 2 : 0));
    } catch (err) {
        console.warn('World shader failed, using the flat background instead.', err);
        document.documentElement.classList.add('no-webgl');
        return;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Phones keep the room in textures: a rough one that follows the camera while it moves, and two
    // full-resolution ones, each filled a band at a time once the view stops. The newest finished one
    // is shown while still, and warped to the moving view (with the rough one filling gaps) while not.
    function makeTarget(filter, type = gl.UNSIGNED_BYTE) {
        const T = { tex: gl.createTexture(), fbo: gl.createFramebuffer(), w: 0, h: 0, type };
        gl.bindTexture(gl.TEXTURE_2D, T.tex);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, filter], [gl.TEXTURE_MAG_FILTER, filter],
                              [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        return T;
    }
    function sizeTarget(T, w, h) {
        if (T.w === w && T.h === h) return false;
        T.w = w;
        T.h = h;
        gl.bindTexture(gl.TEXTURE_2D, T.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, T.type, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, T.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, T.tex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return true;
    }
    // Warping needs the sharp frames' distance in half floats: 8 bits leave steps that show as stripes
    // once the view moves. Without them, phones show the rough frame while moving instead.
    const half = lite && gl.getExtension('OES_texture_half_float');
    let warp = false;
    if (half) {
        gl.getExtension('EXT_color_buffer_half_float');
        const probe = makeTarget(gl.NEAREST, half.HALF_FLOAT_OES);
        sizeTarget(probe, 4, 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, probe.fbo);
        warp = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(probe.fbo);
        gl.deleteTexture(probe.tex);
    }
    const sharpType = warp ? half.HALF_FLOAT_OES : gl.UNSIGNED_BYTE;
    const rough = lite ? makeTarget(gl.LINEAR) : null, sharps = lite ? [makeTarget(gl.NEAREST, sharpType), makeTarget(gl.NEAREST, sharpType)] : null;
    const softFrame = lite ? makeTarget(gl.LINEAR) : null;   // half size, shown while the view moves or sharpens
    let front = null;   // newest finished sharp frame
    let lastCam = null;              // the view of the last frame shown, for motion blur
    let lastDest = null, destSince = 0;   // where the camera was heading last frame, and since when
    // Parallax: slide sideways (along the camera's right) and up with the mouse or tilt.
    const camOf = (s) => {
        const x = CAM.x - Math.cos(s.yaw) * s.px, z = CAM.z + Math.sin(s.yaw) * s.px, y = CAM.y + s.lift + s.py, cp = Math.cos(s.pitch);
        return { pos: [x, y, z], tgt: [x + Math.sin(s.yaw) * cp * 20, y + Math.sin(s.pitch) * 20, z + Math.cos(s.yaw) * cp * 20], roll: s.roll };
    };
    // About how far the view shifts on screen between two cameras, in CSS px: turn, plus move as in `left` below.
    const camPx = (a, b) => {
        const turn = Math.hypot(...[0, 1, 2].map((i) => (a.tgt[i] - a.pos[i]) - (b.tgt[i] - b.pos[i]))) / 20;
        const move = Math.hypot(...[0, 1, 2].map((i) => a.pos[i] - b.pos[i])) / 40;
        return (turn + move + Math.abs(a.roll - b.roll)) * canvas.clientHeight * 0.6;
    };
    const sameCam = (a, b) => !!a && !!b && Math.abs(a.roll - b.roll) < 1e-5
        && [0, 1, 2].every((i) => Math.abs(a.pos[i] - b.pos[i]) < 1e-4 && Math.abs(a.tgt[i] - b.tgt[i]) < 1e-4);
    let stale = lite, band = 0, sharpDone = false, sharpAt = 0;   // stale: the rough room needs a redraw
    // Phones: a move away from the still, sharp frame first fades the dithered look in over LEAD ms, with the
    // camera held, so the sharp frame never drops to the dithered one in a single frame.
    const LEAD = 250;
    let leadAt = 0, lastShown = false, lastSoftMix = 1;
    // The room pass always draws at one moment: the canopy's color cycle, the sky's sheen and the tumbling shapes
    // outside change with time, and phones redraw the room only for a new sharp frame, so each one jumped ahead.
    const ROOM_TIME = 0;
    const FADE = 1000;     // ms for the sharp room to fade in over the soft one

    // One palette per gravity direction: sky top, sky low, ink, canopy hue shift.
    const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    const PALETTES = [
        ['#f2a06a', '#f8eee2', '#1c2138', 0.0],
        ['#c99ae9', '#fbf8fe', '#1d1a33', 0.25],
        ['#7fd4c2', '#f7fdfa', '#18282e', 0.5],
        ['#f28a9c', '#fff8f6', '#2a1b26', 0.75],
    ].map((p) => [hex(p[0]), hex(p[1]), hex(p[2]), [p[3]]]);

    const CAM = { x: 40, y: 20, z: 110 };   // near the room's back corner, glass wall on the left
    const TREE = [0, 0, 0];                  // main tree position; set per layout
    const target = { yaw: 0, pitch: 0, lift: 0, roll: 0, pal: 0, px: 0, py: 0 };
    const cur = Object.assign({}, target);
    let look = { x: 0, y: 0 };      // mouse or tilt, -1..1
    let tiltGoal = null;            // where tilt wants look to be; look glides there
    let glide = null;               // that glide's start: where look was, and when
    const GLIDE = 1600;             // ms for a tilt glide, start to stop
    let scale = lite ? 0.4 : 0.75;
    // Behind the reused sharp frame and the soft half-size finish the rough frame barely shows: let it go lower, for frames.
    const maxScale = lite ? 0.6 : 1.0, minScale = lite ? (warp ? 0.12 : 0.18) : 0.3;
    const slowMs = warp ? 28 : 40;   // a heavy frame slower than this counts toward lowering the resolution

    function resize() {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        // The canvas's own size, not the window's: a phone's address bar changes innerHeight, not this.
        const cw = canvas.clientWidth * dpr, ch = canvas.clientHeight * dpr;
        const size = (s) => [Math.max(1, Math.round(cw * s)), Math.max(1, Math.round(ch * s))];
        // Phones show the finished frame at full resolution; there scale sets the rough room's.
        const [w, h] = size(lite ? 1 : scale);
        if (w !== canvas.width || h !== canvas.height) { canvas.width = w; canvas.height = h; }
        if (lite) {
            if (sizeTarget(sharps[0], w, h) | sizeTarget(sharps[1], w, h)) { band = 0; sharpDone = false; front = null; }
            if (sizeTarget(rough, ...size(scale))) stale = true;
            sizeTarget(softFrame, ...size(0.5));
        }
    }

    function palette(v) {
        const n = PALETTES.length;
        const i = ((Math.floor(v) % n) + n) % n;
        const j = (i + 1) % n;
        const f = v - Math.floor(v);
        return [0, 1, 2, 3].map((k) => PALETTES[i][k].map((c, m) => c + (PALETTES[j][k][m] - c) * f));
    }

    // Drifting leaves: position, spin and fade worked out once per frame here, not for every pixel.
    const leafA = new Float32Array(4 * LEAVES), leafB = new Float32Array(4 * LEAVES);
    const fract = (v) => v - Math.floor(v);
    const ease = (a, b, v) => { const k = Math.min(1, Math.max(0, (v - a) / (b - a))); return k * k * (3 - 2 * k); };
    const seeds = Array.from({ length: LEAVES }, (_, i) => [12.9898, 78.233, 37.719].map((m) => fract(Math.sin((i * 7.31 + 1.7) * m) * 43758.5453)));
    function leaves(time) {
        seeds.forEach(([hx, hy, hz], i) => {
            const life = fract(time * (0.025 + 0.02 * hy) + hz);
            const fade = ease(0, 0.12, life) * ease(1, 0.8, life);
            leafA.set([(hx - 0.5) * 250 + 4 * Math.sin(time * 0.6 + hy * 6.3), 12 + life * 140,
                       -160 + hy * 255 + 4 * Math.cos(time * 0.5 + hx * 6.3), fade * (0.75 + 0.25 * Math.sin(time * 3 + hz * 40))], 4 * i);
            leafB.set([time * (0.6 + hx) + hz * 6.3, time * (0.4 + hy) + hx * 6.3, hx, fade], 4 * i);
        });
    }

    // Returns true if a heavy pass ran (one that marches the room), 'band' for a sharpening band, else false.
    function draw(moving, lead = null) {   // lead: 0 to 1 while held for the lead-in
        const [top, low, ink, hue] = palette(cur.pal);
        const time = reduceMotion ? 0 : (performance.now() - t0) / 1000;
        leaves(time);
        const cam = camOf(cur);
        const prevCam = lastCam || cam;
        let fade = 0, hist = null, histFade = 0, softMix = 0, blend = 0, view = cam, shown = false;   // view: the camera a pass draws from
        const run = (U, T, rows, tm) => {
            const w = T ? T.w : canvas.width, h = T ? T.h : canvas.height;
            gl.bindFramebuffer(gl.FRAMEBUFFER, T ? T.fbo : null);
            gl.viewport(0, 0, w, h);
            if (rows) { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, rows[0], w, rows[1]); }
            gl.useProgram(U.prog);
            gl.uniform2f(U.uRes, w, h);
            gl.uniform1f(U.uCell, w / canvas.clientWidth);
            gl.uniform3fv(U.uPos, view.pos);
            gl.uniform3f(U.uTree, TREE[0], TREE[1], TREE[2]);
            gl.uniform3fv(U.uTgt, view.tgt);
            gl.uniform1f(U.uRoll, view.roll);
            gl.uniform3fv(U.uSkyTop, top);
            gl.uniform3fv(U.uSkyLow, low);
            gl.uniform3fv(U.uInk, ink);
            gl.uniform1f(U.uHue, hue[0]);
            gl.uniform1f(U.uTime, tm);
            if (U.uLeafA) { gl.uniform4fv(U.uLeafA, leafA); gl.uniform4fv(U.uLeafB, leafB); }
            if (U.uPPos) { gl.uniform3fv(U.uPPos, prevCam.pos); gl.uniform3fv(U.uPTgt, prevCam.tgt); gl.uniform1f(U.uPRoll, prevCam.roll); }
            if (U.uSoft) { gl.uniform1i(U.uSoft, 3); gl.uniform2f(U.uSoftRes, softFrame.w, softFrame.h); }
            if (U.uDither) { gl.uniform1f(U.uDither, T === softFrame ? 0 : 1); gl.uniform1f(U.uSoftMix, T === softFrame ? 0 : softMix); }
            if (U.uHist) {
                gl.uniform1i(U.uSharp, 1);
                gl.uniform1i(U.uHist, 2);
                gl.uniform1f(U.uBlend, blend);
                gl.uniform1f(U.uHistOk, hist ? 1 : 0);
                gl.uniform1f(U.uHistFade, histFade);
                gl.uniform2f(U.uRough, rough.w, rough.h);
                if (hist) {
                    gl.uniform3fv(U.uHPos, hist.cam.pos);
                    gl.uniform3fv(U.uHTgt, hist.cam.tgt);
                    gl.uniform1f(U.uHRoll, hist.cam.roll);
                }
            }
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            if (rows) gl.disable(gl.SCISSOR_TEST);
        };
        let heavy = !roomPass;
        if (roomPass) {
            // Where the camera will stop, and whether it is landing: within about 10 CSS pixels of there, heading to
            // a place that has held still for a moment. Then also sharpen for that place, so the new frame is ready about
            // when the camera stops. The rough room is still redrawn: soft frames check the reused sharp frame against it,
            // and one a few pixels behind let its stale copy through beside every edge (window frames doubled).
            // Held for the lead-in: the camera stays put, so the sharp frame stays current and shown.
            const dest = lead !== null ? cur : tiltGoal ? updateTarget(tiltGoal, { ...target }) : target;
            const destCam = camOf(dest);
            if (!sameCam(destCam, lastDest)) destSince = performance.now();
            lastDest = destCam;
            const steady = performance.now() - destSince > 80;   // not between two scroll events
            const left = (Math.abs(dest.yaw - cur.yaw) + Math.abs(dest.pitch - cur.pitch) + Math.abs(dest.roll - cur.roll)
                + (Math.abs(dest.px - cur.px) + Math.abs(dest.py - cur.py) + Math.abs(dest.lift - cur.lift)) / 40) * canvas.clientHeight * 0.6;
            const landing = moving && warp && steady && left < 10 && Math.abs(dest.pal - cur.pal) < 0.002;
            const sharpen = landing || (!moving && !stale);
            if (moving || stale) {
                run(roomPass, rough, null, ROOM_TIME);
                if (moving && !landing) { band = 0; sharpDone = false; }
                stale = false;
                heavy = true;
            }
            if (sharpen) {
                const back = sharps[front === sharps[0] ? 1 : 0];
                // The finished or half-done frame is for another place: start over.
                if (sharpDone ? !sameCam(front.cam, destCam) : band > 0 && !sameCam(back.cam, destCam)) { band = 0; sharpDone = false; }
                if (!sharpDone) {
                    // Sharpen a band at a time into the spare frame, each band costing about a rough frame, but no
                    // less than a tenth of the screen: the view is (nearly) still, so slower frames don't show.
                    if (band === 0) back.cam = destCam;
                    const rows = Math.max(8, Math.ceil(Math.max(rough.w * rough.h, 0.1 * back.w * back.h) / back.w));
                    view = destCam;
                    run(roomPass, back, [band, rows], ROOM_TIME);
                    view = cam;
                    band += rows;
                    sharpDone = band >= back.h;
                    if (sharpDone) { front = back; sharpAt = performance.now(); }
                    heavy = 'band';   // a room pass, but not one the resolution tuning should judge
                }
            }
            // Soft frames warp the newest sharp frame to the view. A finished one shows as is once the camera is within
            // half a pixel of where it was made for, fading in from the last soft frame. Fading in sooner left that soft
            // frame behind while the camera went on, and the fade showed both images apart (window frames doubled).
            shown = sharpDone && left < 0.5;
            if (sharpDone && !shown) sharpAt = performance.now();   // the fade starts on arrival
            const f = Math.min(1, (performance.now() - sharpAt) / FADE);
            fade = shown ? f * f * (3 - 2 * f) : 0;
            hist = warp && !shown ? front : null;
            // The reused frame keeps the colors of where it was drawn, and the iridescence changes with the angle: fade
            // it out from 8 to 60 CSS px away, into the live rough room, so the new sharp frame fades in over the right colors.
            if (hist) {
                const u = Math.min(1, Math.max(0, (camPx(hist.cam, cam) - 8) / 52));
                histFade = u * u * (3 - 2 * u);
                if (histFade === 1) hist = null;   // all rough: skip the reuse
            }
            blend = shown ? 1 : 0;
            gl.activeTexture(gl.TEXTURE2);
            gl.bindTexture(gl.TEXTURE_2D, hist ? hist.tex : rough.tex);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, front ? front.tex : rough.tex);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, rough.tex);
        }
        // Moving or sharpening: finish at half size and spread it over the screen, soft. Once the sharp frame is
        // in, finish at full size, fading out of the last soft frame while the sharp one fades in.
        const soft = roomPass && !shown;
        if (roomPass) {
            softMix = Math.max(1 - fade, lead || 0);
            lastShown = shown;
            lastSoftMix = softMix;
            gl.activeTexture(gl.TEXTURE3);
            gl.bindTexture(gl.TEXTURE_2D, soft ? rough.tex : softFrame.tex);   // never read the frame being drawn into
        }
        if (soft) {
            run(finishPass, softFrame, null, time);
            gl.bindTexture(gl.TEXTURE_2D, softFrame.tex);
            run(blitPass, null, null, time);
        } else if (lead > 0) {
            // Lead-in: draw this view's soft frame from the sharp one, then mix it in at full size. At a mix of 1 this
            // is exactly the blit above, so the move picks up from it without a jump.
            gl.bindTexture(gl.TEXTURE_2D, rough.tex);
            run(finishPass, softFrame, null, time);
            gl.bindTexture(gl.TEXTURE_2D, softFrame.tex);
            run(finishPass, null, null, time);
        } else run(finishPass, null, null, time);
        gl.activeTexture(gl.TEXTURE0);
        lastCam = cam;
        return heavy;
    }

    // Ease toward the target; between moves keep a slow ambient shimmer at about 30 fps.
    const t0 = performance.now();
    let ambient = !reduceMotion;
    // Add ?fps to the address for a small meter: frames per second, render size, GPU.
    const meter = /[?&]fps\b/.test(location.search) ? document.body.appendChild(document.createElement('div')) : null;
    let draws = 0, rooms = 0, meterAt = 0, gpu = '';
    if (meter) {
        meter.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:99;font:11px/1.3 monospace;background:#fff;color:#000;padding:3px 6px;max-width:90vw';
        const ri = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = ri ? gl.getParameter(ri.UNMASKED_RENDERER_WEBGL) : '';
    }
    const gap = 32;                 // ambient frame interval, ms
    let raf = 0, last = 0, lastDraw = 0, slow = 0, fast = 0, heavy = false;
    function frame(now) {
        raf = 0;
        const span = last ? now - last : 16;     // how long the previous frame took
        const dt = Math.min(span, 100);
        last = now;
        const k = reduceMotion ? 1 : 1 - Math.pow(0.0015, dt / 1000);
        let moving = false;
        if (roomPass && lastShown && !leadAt) {
            const wants = (tiltGoal && glide && performance.now() - glide.at < GLIDE)
                || ['yaw', 'pitch', 'lift', 'roll', 'pal', 'px', 'py'].some((key) => Math.abs(target[key] - cur[key]) > 0.0005);
            if (wants) leadAt = now - lastSoftMix * LEAD;   // mid-way through a fade to sharp: start from where it is
        }
        let lead = 0, hold = false;
        if (leadAt) {
            lead = Math.min(1, (now - leadAt) / LEAD);
            hold = lead < 1;
            if (!hold) leadAt = 0;
            else if (glide) glide.at += dt;   // the tilt glide waits too
        }
        if (tiltGoal) {
            // Cubic ease-out: full speed at the start, slowing smoothly to a stop exactly at the goal after GLIDE ms.
            // An exponential glide never quite arrives: its tail crept on, and cutting the tail showed as a snap.
            const u = Math.min(1, Math.max(0, (performance.now() - glide.at) / GLIDE)), e = (1 - u) ** 3;
            look = { x: tiltGoal.x + (glide.from.x - tiltGoal.x) * e, y: tiltGoal.y + (glide.from.y - tiltGoal.y) * e };
            if (u < 1 && !hold) moving = true;
            updateTarget();
        }
        if (!hold) for (const key of ['yaw', 'pitch', 'lift', 'roll', 'pal', 'px', 'py']) {
            const diff = target[key] - cur[key];
            // Within about a quarter pixel, land: the camera counts as still and the sharp frame can start.
            if (Math.abs(diff) > 0.0005) { cur[key] += diff * k; moving = true; } else cur[key] = target[key];
        }
        // Adapt resolution to keep the heavy pass smooth on slower GPUs: span is what the last one cost.
        if (heavy === true) {
            if (span > slowMs) { slow++; fast = 0; } else if (span < 14) { fast++; slow = 0; } else { slow = fast = 0; }
            if (slow > 3 && scale > minScale) { scale = Math.max(minScale, scale * (span > 120 ? 0.7 : 0.85)); slow = 0; resize(); }
            else if (slow > 8 && !roomPass) ambient = false;     // still slow at the lowest resolution: draw only when the view moves
            if (fast > 90 && scale < maxScale) { scale = Math.min(maxScale, scale * 1.1); fast = 0; resize(); }
        }
        heavy = false;
        const sharpening = roomPass && (!sharpDone || now - sharpAt < FADE + 50);
        if (moving || stale || sharpening || hold || now - lastDraw > gap) { heavy = draw(moving, hold ? lead : null); lastDraw = now; draws++; if (heavy) rooms++; }
        if (meter && now - meterAt > 1000) {
            const per = (n) => Math.round(n * 1000 / (now - meterAt));
            meter.textContent = `${per(draws)} fps${roomPass ? ` (room ${per(rooms)})` : ''} · ${canvas.width}×${canvas.height} · scale ${scale.toFixed(2)}${roomPass ? (sharpDone ? ' · sharp' : ' · rough') + (warp ? '' : ' · no warp') : ''}${ambient ? '' : ' · still'} · ${gpu}`;
            draws = rooms = 0; meterAt = now;
        }
        if ((moving || ambient || sharpening || hold) && !document.hidden) raf = requestAnimationFrame(frame);
        else last = 0;
    }
    function kick() { if (!raf) raf = requestAnimationFrame(frame); }

    function updateTarget(l = look, s = target) {
        // Scrolling rises and tips the view down toward the floor; mouse or tilt looks around.
        // Measured against the canvas, not innerHeight: a phone's address bar would shift the camera.
        const progress = Math.min(1, window.scrollY / Math.max(1, document.documentElement.scrollHeight - canvas.clientHeight));

        // Wide screens use a longer lens (FOCAL in the shader), so step back from the tree.
        // Phones step back too, with a wider lens, so both trees fit side by side.
        const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);   // steady while the address bar slides
        const portrait = Math.max(0, 1 - aspect);
        const wide = Math.min(1, Math.max(0, (aspect - 0.8) / 0.7));
        const narrow = Math.min(1, Math.max(0, (0.8 - aspect) / 0.35));
        CAM.x = 40 + 20 * wide + 20 * narrow;
        CAM.z = 110 + 40 * wide + 40 * narrow;
        // Wide screens: slide the tree straight screen-left, toward the window, so it stands near the
        // left edge of the centered panels and balances the hanging tree on the right.
        TREE[0] = -50 * wide;
        TREE[2] = 37 * wide;
        // Mouse and tilt move the view the way the screen faces: once Gravity has rolled the camera, turn
        // their right and up by the roll (the shader's basis turns the screen's axes the same way).
        const rc = Math.cos(s.roll), rs = Math.sin(s.roll);
        const right = (h, v) => h * rc - v * rs, up = (h, v) => h * rs + v * rc;
        s.yaw = -2.70 + wide * 0.195 - narrow * 0.03 - portrait * 0.05 - right(l.x * 0.3, l.y * 0.15);
        s.pitch = 0.36 - wide * 0.12 + narrow * 0.09 - progress * 0.3 + up(l.x * 0.3, l.y * 0.15);
        s.lift = progress * 64;
        s.px = right(l.x * 10, l.y * 6);
        s.py = up(l.x * 10, l.y * 6);
        return s;
    }

    const motionBtn = document.querySelector('.motion');
    const DOE = window.DeviceOrientationEvent;
    const askTilt = coarse && DOE && typeof DOE.requestPermission === 'function';   // iOS: tilt needs a tap

    // Device tilt, like a camera gimbal: relative to a center that starts where the phone was held,
    // and that the phone drags along once it turns past the range, so turning back moves the view at once.
    const RANGE = 25;   // degrees of tilt for the full look
    // The phone reports three angles (alpha, beta, gamma). Near upright they flip and swing for tiny moves
    // (gimbal lock), so work with the rotation they describe instead, which has no such points: a 3x3
    // matrix, device to earth, row by row. The view follows where the back of the phone points, measured
    // against a reference rotation; turning the phone in the screen's plane does nothing.
    const rad = Math.PI / 180;
    const rotation = (a, b, g) => {   // Z-X'-Y'' as the DeviceOrientation spec defines them
        const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
        return [ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
                sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
                -cb * sg, sb, cb * cg];
    };
    const mul = (A, B) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]));
    const turnY = (r) => [Math.cos(r), 0, Math.sin(r), 0, 1, 0, -Math.sin(r), 0, Math.cos(r)];   // about the device's up axis
    const turnX = (r) => [1, 0, 0, 0, Math.cos(r), -Math.sin(r), 0, Math.sin(r), Math.cos(r)];   // about its right axis
    let ref = null;   // the rotation the view is centered on
    const aim = (R) => {   // where the back of the phone (0, 0, -1) points, in ref's frame: [yaw, pitch] in degrees
        const v = [0, 1, 2].map((i) => -(ref[i] * R[2] + ref[3 + i] * R[5] + ref[6 + i] * R[8]));
        return [Math.atan2(v[0], -v[2]) / rad, Math.atan2(v[1], Math.hypot(v[0], v[2])) / rad];
    };
    const tiltLook = (e) => {
        const R = rotation((e.alpha || 0) * rad, e.beta * rad, e.gamma * rad);
        if (!ref) ref = R;
        // Like a camera gimbal: past RANGE, turn the reference along so the view stays at the edge.
        let [yaw, pitch] = aim(R);
        if (Math.abs(yaw) > RANGE) { ref = mul(ref, turnY((Math.sign(yaw) * RANGE - yaw) * rad)); [yaw, pitch] = aim(R); }
        if (Math.abs(pitch) > RANGE) { ref = mul(ref, turnX((pitch - Math.sign(pitch) * RANGE) * rad)); [yaw, pitch] = aim(R); }
        const clamp = (v) => Math.max(-1, Math.min(1, v));
        return { x: clamp(yaw / RANGE), y: clamp(pitch / RANGE) };
    };
    const onTilt = (e) => {
        if (e.beta == null || e.gamma == null) return;
        if (!ref && motionBtn && !reduceMotion) motionBtn.hidden = true;
        const next = tiltLook(e);
        // Ignore changes under about 5 degrees: hand tremor would keep moving the camera and redrawing the room.
        const from = tiltGoal || look;
        if (Math.abs(next.x - from.x) < 5 / RANGE && Math.abs(next.y - from.y) < 5 / RANGE) return;
        tiltGoal = next;   // frame() glides look there, from where it is now
        glide = { from: look, at: performance.now() };
        kick();
    };
    function startMotion() {
        window.addEventListener('pointermove', (e) => {
            if (e.pointerType !== 'mouse') return;
            look = { x: e.clientX / innerWidth * 2 - 1, y: -(e.clientY / innerHeight * 2 - 1) };
            updateTarget();
            kick();
        }, { passive: true });
        if (DOE && coarse) window.addEventListener('deviceorientation', onTilt);
    }
    if (!reduceMotion) startMotion();
    if (motionBtn && (reduceMotion || askTilt)) {
        motionBtn.hidden = false;
        motionBtn.addEventListener('click', () => {
            if (askTilt) DOE.requestPermission().then((state) => { if (state === 'granted') motionBtn.hidden = true; }).catch(() => {});
            else motionBtn.hidden = true;
            if (reduceMotion) {
                reduceMotion = false;
                ambient = true;
                try { localStorage.setItem('motion', 'on'); } catch (e) {}
                startMotion();
                kick();
            }
        });
    }

    window.addEventListener('scroll', () => { updateTarget(); kick(); }, { passive: true });

    const gravityBtn = document.querySelector('.gravity');
    if (gravityBtn) {
        gravityBtn.addEventListener('click', () => {
            target.roll += Math.PI / 2;
            target.pal += 1;
            updateTarget();   // re-aim the mouse or tilt offset for the new roll
            kick();
        });
    }

    const viewBtn = document.querySelector('.view');
    if (viewBtn) {
        viewBtn.hidden = false;   // only once there is a background to look at
        viewBtn.addEventListener('click', () => {
            const off = document.documentElement.classList.toggle('cards-off');
            viewBtn.textContent = off ? 'Show' : 'Hide';
            viewBtn.setAttribute('aria-label', off ? 'Show the profile cards' : 'Hide the profile cards to see the background');
        });
    }

    let resizeTimer = 0;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { resize(); updateTarget(); kick(); }, 120);
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); document.documentElement.classList.add('no-webgl'); });

    updateTarget();
    Object.assign(cur, target);
    resize();
    kick();
})();
