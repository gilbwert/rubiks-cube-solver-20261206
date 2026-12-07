// Two-phase Rubik's Cube solver for make.fun's rubiks-cube-solver-01
// (run 2026-12-06). Written from scratch in cubie coordinates.
//
// Method (Kociemba-style two-phase):
//   Phase 1 drives (twist, flip, slice) into the subgroup
//   G1 = <U, D, R2, L2, F2, B2>; phase 2 solves inside G1 with the
//   (cornerPerm, edgePerm, slicePerm) coordinates. Exact BFS pruning tables
//   over coordinate pairs — (twist,slice), (flip,slice), (twist,flip) for
//   phase 1 and (cornerPerm,slicePerm), (edgePerm,slicePerm) for phase 2 —
//   are built at startup from the cubie move definitions.
//
//   Phase-1 prefixes are enumerated by increasing exact depth; each G1 state
//   reached is evaluated best-first by its phase-2 lower bound, with an IDA*
//   that returns the exact phase-2 minimum (cached per state). Candidates
//   that cannot beat the incumbent are skipped from the bound alone. The
//   whole search runs in three whole-cube orientations, each also inverted.
//
// Determinism: the search is budgeted in expanded nodes, never by the clock,
// so two runs on the same input produce byte-identical output.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cubie model (Kociemba facelet order U,R,F,D,L,B)
// Corners: URF UFL ULB UBR DFR DLF DBL DRB. Edges: UR UF UL UB DR DF DL DB FR FL BL BR.
// ---------------------------------------------------------------------------

const BASIC = [
  // U
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // R
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // F
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  // D
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // L
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // B
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

function identityCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// a followed by b: result[i] reads through b's permutation first.
function mul(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { const j = b.cp[i]; cp[i] = a.cp[j]; co[i] = (a.co[j] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const j = b.ep[i]; ep[i] = a.ep[j]; eo[i] = (a.eo[j] + b.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

// The 18 moves: move m = face (m/3) turned (m%3)+1 quarter turns.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  const once = { cp: BASIC[f].cp.slice(), co: BASIC[f].co.slice(), ep: BASIC[f].ep.slice(), eo: BASIC[f].eo.slice() };
  MOVES.push(once);
  const twice = mul(once, once);
  MOVES.push(twice);
  MOVES.push(mul(twice, once));
}

function applyMoves(cube, moves) {
  let c = cube;
  for (const m of moves) c = mul(c, MOVES[m]);
  return c;
}

function inverseCube(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[c.cp[i]] = i; co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[c.ep[i]] = i; eo[c.ep[i]] = (2 - c.eo[i]) % 2; }
  return { cp, co, ep, eo };
}

// Inverse of a move sequence, as move numbers.
function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i], p = m % 3;
    out.push(m - p + (p === 1 ? 1 : p === 0 ? 2 : 0));
  }
  return out;
}

// Merge adjacent turns of the same face; drop cancellations.
function cleanup(moves) {
  const stack = [];
  for (const m of moves) {
    const face = (m / 3) | 0;
    let q = (m % 3) + 1; // quarter turns, 1..3
    if (stack.length && ((stack[stack.length - 1] / 3) | 0) === face) {
      const prev = stack.pop();
      q = (q + (prev % 3) + 1) % 4;
      if (q === 0) continue;
    }
    stack.push(face * 3 + q - 1);
  }
  return stack;
}

// ---------------------------------------------------------------------------
// Facelet parsing (Kociemba order: U R F D L B, nine facelets each)
// ---------------------------------------------------------------------------

const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  const c = identityCube();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    for (let j = 0; j < 8; j++) {
      const cc = CORNER_COLORS[j];
      if (cc[0] === a && cc[1] === b && cc[2] === d) { c.cp[i] = j; break; }
    }
    c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    for (let j = 0; j < 12; j++) {
      const ec = EDGE_COLORS[j];
      if (ec[0] === a && ec[1] === b) { c.ep[i] = j; c.eo[i] = 0; break; }
      if (ec[0] === b && ec[1] === a) { c.ep[i] = j; c.eo[i] = 1; break; }
    }
  }
  return c;
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495;
const N_CPERM = 40320, N_EPERM = 40320, N_SPERM = 24;
const SLICE_GOAL = 494; // colex rank of slice-edge positions {8,9,10,11}

function twistOf(c) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + c.co[i]; return t; }
function flipOf(c) { let f = 0; for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i]; return f; }

const CNK = [];
for (let n = 0; n <= 12; n++) { CNK.push(new Array(13).fill(0)); for (let k = 0; k <= n && k <= 12; k++) CNK[n][k] = k === 0 || k === n ? 1 : CNK[n - 1][k - 1] + CNK[n - 1][k]; }

function sliceOf(c) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let r = 0;
  for (let j = 0; j < 4; j++) r += CNK[pos[j]][j + 1];
  return r;
}

function permRank(p) {
  let r = 0;
  for (let i = 0; i < p.length; i++) {
    let cnt = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) cnt++;
    r = r * (p.length - i) + cnt;
  }
  return r;
}

function cornPermOf(c) { return permRank(c.cp); }
function edgePermOf(c) { return permRank(c.ep.slice(0, 8)); }
function slicePermOf(c) { return permRank([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8]); }

function cubeWithTwist(t) {
  const c = identityCube(); let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; sum += c.co[i]; t = (t / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3; return c;
}
function cubeWithFlip(f) {
  const c = identityCube(); let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = f % 2; sum += c.eo[i]; f = (f / 2) | 0; }
  c.eo[11] = (2 - (sum % 2)) % 2; return c;
}
function cubeWithSlice(r) {
  const c = identityCube();
  const pos = [];
  let rem = r;
  for (let j = 3; j >= 0; j--) {
    let p = j;
    while (CNK[p + 1][j + 1] <= rem) p++;
    pos.unshift(p); rem -= CNK[p][j + 1];
  }
  const inSlice = new Set(pos);
  let se = 8, oe = 0;
  for (let i = 0; i < 12; i++) c.ep[i] = inSlice.has(i) ? se++ : oe++;
  return c;
}
const FACTS = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function cubeWithPerm(n, rank, setter) {
  const c = identityCube();
  const items = []; for (let i = 0; i < n; i++) items.push(i);
  const p = new Array(n);
  let r = rank;
  for (let i = 0; i < n; i++) { const f = FACTS[n - 1 - i]; const idx = (r / f) | 0; r -= idx * f; p[i] = items.splice(idx, 1)[0]; }
  setter(c, p);
  return c;
}

// ---------------------------------------------------------------------------
// Move tables over coordinates, and BFS pruning tables (built once)
// ---------------------------------------------------------------------------

const P2MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U U2 U' D D2 D' R2 L2 F2 B2
const P2FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

let twistMove, flipMove, sliceMove, cornMove, edgeMove, spermMove;
let pruneTS, pruneFS, pruneTF, pruneCS, pruneES;
let tablesReady = false;

function buildTables() {
  if (tablesReady) return;
  twistMove = new Uint16Array(N_TWIST * 18);
  for (let t = 0; t < N_TWIST; t++) { const c = cubeWithTwist(t); for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = twistOf(mul(c, MOVES[m])); }
  flipMove = new Uint16Array(N_FLIP * 18);
  for (let t = 0; t < N_FLIP; t++) { const c = cubeWithFlip(t); for (let m = 0; m < 18; m++) flipMove[t * 18 + m] = flipOf(mul(c, MOVES[m])); }
  sliceMove = new Uint16Array(N_SLICE * 18);
  for (let t = 0; t < N_SLICE; t++) { const c = cubeWithSlice(t); for (let m = 0; m < 18; m++) sliceMove[t * 18 + m] = sliceOf(mul(c, MOVES[m])); }

  cornMove = new Uint16Array(N_CPERM * 10);
  for (let t = 0; t < N_CPERM; t++) { const c = cubeWithPerm(8, t, (cc, p) => { cc.cp = p; }); for (let k = 0; k < 10; k++) cornMove[t * 10 + k] = cornPermOf(mul(c, MOVES[P2MOVES[k]])); }
  edgeMove = new Uint16Array(N_EPERM * 10);
  for (let t = 0; t < N_EPERM; t++) { const c = cubeWithPerm(8, t, (cc, p) => { for (let i = 0; i < 8; i++) cc.ep[i] = p[i]; }); for (let k = 0; k < 10; k++) edgeMove[t * 10 + k] = edgePermOf(mul(c, MOVES[P2MOVES[k]])); }
  spermMove = new Uint8Array(N_SPERM * 10);
  for (let t = 0; t < N_SPERM; t++) { const c = cubeWithPerm(4, t, (cc, p) => { for (let i = 0; i < 4; i++) cc.ep[8 + i] = p[i] + 8; }); for (let k = 0; k < 10; k++) spermMove[t * 10 + k] = slicePermOf(mul(c, MOVES[P2MOVES[k]])); }

  pruneTS = bfsPairs(N_TWIST, N_SLICE, twistMove, sliceMove, 0, SLICE_GOAL, 18);
  pruneFS = bfsPairs(N_FLIP, N_SLICE, flipMove, sliceMove, 0, SLICE_GOAL, 18);
  pruneTF = bfsPairs(N_TWIST, N_FLIP, twistMove, flipMove, 0, 0, 18);
  pruneCS = bfsPairs(N_CPERM, N_SPERM, cornMove, spermMove, 0, 0, 10);
  pruneES = bfsPairs(N_EPERM, N_SPERM, edgeMove, spermMove, 0, 0, 10);
  tablesReady = true;
}

// BFS distances over coordinate pairs (a, b) under shared moves.
function bfsPairs(na, nb, moveA, moveB, startA, startB, nMoves) {
  const dist = new Uint8Array(na * nb).fill(255);
  const queue = new Int32Array(na * nb);
  let head = 0, tail = 0;
  const s = startA * nb + startB;
  dist[s] = 0; queue[tail++] = s;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / nb) | 0, b = cur % nb;
    const d = dist[cur] + 1;
    const aBase = a * nMoves, bBase = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = moveA[aBase + m] * nb + moveB[bBase + m];
      if (dist[nxt] === 255) { dist[nxt] = d; queue[tail++] = nxt; }
    }
  }
  return dist;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U R F D L B
const LEVEL_CAP = 2_000_000;    // max nodes enumerating one phase-1 depth

function phase1Heuristic(t, f, s) {
  const a = pruneTS[t * N_SLICE + s];
  const b = pruneFS[f * N_SLICE + s];
  const c = pruneTF[t * N_FLIP + f];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}

function phase2Heuristic(cp, ep, sp) {
  const a = pruneCS[cp * 24 + sp], b = pruneES[ep * 24 + sp];
  return a > b ? a : b;
}

// IDA* inside G1: shortest solution of length <= limit, or null.
function solvePhase2(cp0, ep0, sp0, limit, budget) {
  const h0 = phase2Heuristic(cp0, ep0, sp0);
  const path = [];
  for (let depth = h0; depth <= limit; depth++) {
    const found = p2ida(cp0, ep0, sp0, depth, -1, path, budget);
    if (found) return path.slice();
    if (budget.n <= 0) return null;
  }
  return null;
}

function p2ida(cp, ep, sp, depth, lastFace, path, budget) {
  if (budget.n-- <= 0) return false;
  const h = phase2Heuristic(cp, ep, sp);
  if (h > depth) return false;
  if (h === 0) return depth === 0;
  if (depth === 0) return false;
  for (let k = 0; k < 10; k++) {
    const face = P2FACE[k];
    if (face === lastFace) continue;
    if (lastFace >= 0 && OPP[lastFace] === face && face < lastFace) continue;
    path.push(P2MOVES[k]);
    if (p2ida(cornMove[cp * 10 + k], edgeMove[ep * 10 + k], spermMove[sp * 10 + k], depth - 1, face, path, budget)) return true;
    path.pop();
    if (budget.n <= 0) return false;
  }
  return false;
}

// Combined two-phase solve of one cubie cube in one orientation.
// Returns {moves, len} or null. `budget` is {n}, consumed as nodes expand.
function solveConfig(cube, budget, bestLen) {
  const t0 = twistOf(cube), f0 = flipOf(cube), s0 = sliceOf(cube);
  const h1 = phase1Heuristic(t0, f0, s0);
  let best = null;
  let curBest = bestLen;
  const p2cache = new Map();
  const path = [];

  function evalState(cp, ep, sp, prefix) {
    const key = (cp * N_EPERM + ep) * 24 + sp;
    let entry = p2cache.get(key);
    if (entry === undefined) {
      entry = { h2: phase2Heuristic(cp, ep, sp), min: undefined, noneUpTo: -1, sol: null };
      p2cache.set(key, entry);
    }
    const d1 = prefix.length;
    if (d1 + entry.h2 >= curBest) return;
    if (entry.min === undefined) {
      if (entry.noneUpTo >= curBest - d1) return;
      const sol = solvePhase2(cp, ep, sp, curBest - d1 - 1, budget);
      if (sol) { entry.min = sol.length; entry.sol = sol; }
      else { if (budget.n > 0) entry.noneUpTo = curBest - d1 - 1; return; }
    }
    if (d1 + entry.min < curBest) {
      const full = cleanup(prefix.concat(entry.sol));
      if (full.length < curBest) { curBest = full.length; best = { moves: full, len: full.length }; }
    }
  }

  // Enumerate phase-1 prefixes of exact length `depthLeft` that land in G1.
  let enumStopAt = -Infinity;
  function enumerate(t, f, s, depthLeft, lastFace, sink) {
    if (budget.n-- <= 0 || budget.n <= enumStopAt) return;
    const h = phase1Heuristic(t, f, s);
    if (h > depthLeft) return;
    if (depthLeft === 0) {
      if (h === 0) {
        const cube2 = applyMoves(cube, path);
        const cp = cornPermOf(cube2), ep = edgePermOf(cube2), sp = slicePermOf(cube2);
        const key = (cp * N_EPERM + ep) * 24 + sp;
        let entry = p2cache.get(key);
        if (entry === undefined) {
          entry = { h2: phase2Heuristic(cp, ep, sp), min: undefined, noneUpTo: -1, sol: null };
          p2cache.set(key, entry);
        }
        sink.push({ cp, ep, sp, prefix: path.slice(), h2: entry.h2 });
      }
      return;
    }
    const tB = t * 18, fB = f * 18, sB = s * 18;
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      if (lastFace >= 0 && OPP[lastFace] === face && face < lastFace) continue;
      path.push(m);
      enumerate(twistMove[tB + m], flipMove[fB + m], sliceMove[sB + m], depthLeft - 1, face, sink);
      path.pop();
      if (budget.n <= 0 || budget.n <= enumStopAt) return;
    }
  }

  for (let d1 = h1; d1 < curBest && budget.n > 0; d1++) {
    const sink = [];
    enumStopAt = budget.n - LEVEL_CAP;
    enumerate(t0, f0, s0, d1, -1, sink);
    enumStopAt = -Infinity;
    sink.sort((a, b) => a.h2 - b.h2);
    for (const cand of sink) {
      if (budget.n <= 0) break;
      evalState(cand.cp, cand.ep, cand.sp, cand.prefix);
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Whole-cube rotations: try the two-phase axis on each U/D face pair.
// Facelet geometry: each facelet gets a 3D position and outward normal.
// ---------------------------------------------------------------------------

const FACE_NORMAL = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];

function faceletGeom(face, idx) {
  const row = (idx / 3) | 0, col = idx % 3;
  switch (face) {
    case 0: return [[col - 1, 1, row - 1], FACE_NORMAL[0]];        // U: row 0 at back
    case 1: return [[1, 1 - row, 1 - col], FACE_NORMAL[1]];        // R: col 0 at front
    case 2: return [[col - 1, 1 - row, 1], FACE_NORMAL[2]];        // F
    case 3: return [[col - 1, -1, 1 - row], FACE_NORMAL[3]];       // D: row 0 at front
    case 4: return [[-1, 1 - row, col - 1], FACE_NORMAL[4]];       // L: col 0 at back
    default: return [[1 - col, 1 - row, -1], FACE_NORMAL[5]];      // B: col 0 at right
  }
}

const GEOM = [];
const GEOM_INDEX = new Map();
for (let f = 0; f < 6; f++) for (let i = 0; i < 9; i++) {
  const g = faceletGeom(f, i);
  GEOM.push(g);
  GEOM_INDEX.set(g[0].join(',') + '|' + g[1].join(','), f * 9 + i);
}

const NORMAL_TO_FACE = new Map(FACE_NORMAL.map((n, i) => [n.join(','), i]));

// perm: rotatedString[i] = originalString[perm[i]]
// faceMap: rotated-frame face -> original-frame face (for solution moves)
function makeRotation(rot, rotInv) {
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const [p, n] = GEOM[i];
    perm[i] = GEOM_INDEX.get(rotInv(p).join(',') + '|' + rotInv(n).join(','));
  }
  const faceMap = new Array(6);
  for (let f = 0; f < 6; f++) faceMap[f] = NORMAL_TO_FACE.get(rotInv(FACE_NORMAL[f]).join(','));
  return { perm, faceMap };
}

const ROTATIONS = [
  makeRotation(v => v, v => v),
  makeRotation(v => [v[0], -v[2], v[1]], v => [v[0], v[2], -v[1]]),
  makeRotation(v => [-v[1], v[0], v[2]], v => [v[1], -v[0], v[2]]),
];

function rotateString(s, rot) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[i] = s[rot.perm[i]];
  return out.join('');
}

function unmapMoves(moves, rot) {
  return moves.map(m => rot.faceMap[(m / 3) | 0] * 3 + (m % 3));
}

// Solve one cube in all orientations (each also inverted), drawing nodes
// from the shared pool object {n} (its balance is updated in place).
// Returns {moves, len} or null.
function solveCube(facelets, pool) {
  buildTables();
  const configs = [];
  for (const rot of ROTATIONS) {
    configs.push({ rot, inv: false });
    configs.push({ rot, inv: true });
  }
  let best = null;
  let remaining = pool.n;
  for (let ci = 0; ci < configs.length; ci++) {
    const cfg = configs[ci];
    const share = Math.ceil(remaining / (configs.length - ci));
    const budget = { n: share };
    let cube = fromFacelets(rotateString(facelets, cfg.rot));
    if (cfg.inv) cube = inverseCube(cube);
    const res = solveConfig(cube, budget, best ? best.len : 99);
    remaining -= (share - Math.max(0, budget.n));
    if (res) {
      let moves = cfg.inv ? invertMoves(res.moves) : res.moves;
      moves = cleanup(unmapMoves(moves, cfg.rot));
      if (!best || moves.length < best.len) best = { moves, len: moves.length };
    }
    if (remaining <= 0) break;
  }
  pool.n = Math.max(0, remaining);
  return best;
}

// ---------------------------------------------------------------------------
// Driver: read /input/<id>/cube.txt, write /output/<id>/solution.txt
// ---------------------------------------------------------------------------

const MOVE_NAMES = [];
for (let f = 0; f < 6; f++) for (let p = 0; p < 3; p++) MOVE_NAMES.push('URFDLB'[f] + ['', '2', "'"][p]);

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// One node pool for the whole set, shared adaptively: each cube may spend
// an equal share of what is left, so easy cubes bank nodes for hard ones.
// 120M nodes is roughly 9 s of search on the development machine — well
// inside the 60 s wall even on a much slower grader, and because the budget
// counts nodes (never time), the output is identical on any machine.
const TOTAL_BUDGET = 120_000_000;

function main() {
  const ids = readdirSync(INPUT_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();
  buildTables();
  const pool = { n: TOTAL_BUDGET };
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
    const share = Math.ceil(pool.n / (ids.length - i));
    const sub = { n: share };
    const res = solveCube(facelets, sub);
    pool.n -= (share - sub.n); // deduct only what this cube actually spent
    const text = res ? res.moves.map(m => MOVE_NAMES[m]).join(' ') + '\n' : 'U\n';
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), text);
  }
}

main();
