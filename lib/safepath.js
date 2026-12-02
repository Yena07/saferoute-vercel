'use strict';

// SafeRoute 자체 길찾기: 전국 표준 도로망 그래프(route_graph.bin) 위에서
// 비용 = 예상 시간 × (1 + 가중치 × P01 부담) 이 가장 작은 경로를 A*로 찾습니다.
// P01 부담 = 0.8×TAAS2 위험 + 0.1×좁은 길(차로 2개 미만) + 0.1×교차로 부담 (경로 점수와 같은 식)
// 그래프는 taas_accident_collect/build_route_graph.py 가 만듭니다.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DATA_DIR = path.join(__dirname, 'data');
const GRAPH_PATH = path.join(DATA_DIR, 'route_graph.bin');
const TILE_DIR = path.join(DATA_DIR, 'tiles');

// 가중치별 후보. 0 = 예상 시간만, 클수록 P01 부담이 큰 도로(사고 위험·좁은 길·교차로 많은 곳)를 피함
const WEIGHTS = [
    { weight: 0, id: 'SAFEROUTE-FAST', profile: 'SAFEROUTE_FAST' },
    { weight: 3, id: 'SAFEROUTE-BALANCED', profile: 'SAFEROUTE_BALANCED' },
    { weight: 6, id: 'SAFEROUTE-SAFE', profile: 'SAFEROUTE_SAFE' }
];
const MAX_SNAP_M = 1500;
const SAME_ROUTE_OVERLAP = 0.9;
// 휴리스틱용 최고 속도(m/s): 제한속도 120km/h × 계수 0.85
const VMAX = 120 * 0.85 / 3.6;
const COS = Math.cos(36.5 * Math.PI / 180);
const MX = 111320 * COS;
const MY = 111320;

let GRAPH = null;

function loadGraph() {
    if (GRAPH) {
        return GRAPH;
    }
    const buf = fs.readFileSync(GRAPH_PATH);
    if (buf.toString('latin1', 0, 4) !== 'SRG1') {
        throw new Error('route_graph.bin 형식이 아닙니다.');
    }
    const headLen = buf.readUInt32LE(4);
    const head = JSON.parse(buf.toString('utf8', 8, 8 + headLen));
    const base = 8 + headLen;
    const ab = new ArrayBuffer(buf.length - base);
    new Uint8Array(ab).set(buf.subarray(base));
    const types = { '<f4': Float32Array, '<f8': Float64Array, '<u4': Uint32Array, '<i4': Int32Array, '|u1': Uint8Array };
    const g = { head, nodes: head.nodes, edges: head.edges };
    for (const a of head.arrays) {
        const T = types[a.dtype];
        if (!T) {
            throw new Error(`모르는 배열 형식 ${a.dtype}`);
        }
        g[a.name] = new T(ab, a.offset, a.length);
    }
    g.dist = new Float64Array(g.nodes);
    g.prevEdge = new Int32Array(g.nodes);
    g.stamp = new Uint32Array(g.nodes);
    g.closed = new Uint32Array(g.nodes);
    g.round = 0;
    GRAPH = g;
    return g;
}

function cellKey(lon, lat, per) {
    return Math.floor(lon * per) * 10000 + Math.floor(lat * per);
}

function cellRange(g, key) {
    const keys = g.cell_key;
    let lo = 0;
    let hi = keys.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (keys[mid] === key) {
            return [g.cell_start[mid], g.cell_start[mid + 1]];
        }
        if (keys[mid] < key) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return null;
}

// 출발·도착 좌표에서 가장 가까운 '붙일 수 있는' 노드 (고속도로·연결로 제외, 큰 연결 성분 안)
function nearestNode(g, lon, lat) {
    const per = g.head.cell_per_degree;
    const cx = Math.floor(lon * per);
    const cy = Math.floor(lat * per);
    let best = -1;
    let bestD = Infinity;
    for (let r = 0; r <= 2; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) {
                    continue;
                }
                const range = cellRange(g, (cx + dx) * 10000 + (cy + dy));
                if (!range) {
                    continue;
                }
                for (let i = range[0]; i < range[1]; i++) {
                    if (!g.node_snap[i]) {
                        continue;
                    }
                    const d = Math.hypot((g.node_lon[i] - lon) * MX, (g.node_lat[i] - lat) * MY);
                    if (d < bestD) {
                        bestD = d;
                        best = i;
                    }
                }
            }
        }
        // 한 칸(약 1km) 안쪽에서 찾았고 그보다 가까우면 더 넓힐 필요 없음
        if (best >= 0 && bestD <= r * (MY / per)) {
            break;
        }
    }
    return best >= 0 && bestD <= MAX_SNAP_M ? { node: best, distance_m: bestD } : null;
}

// 최소 힙 (값: 노드, 키: 비용 추정)
class Heap {
    constructor() {
        this.keys = [];
        this.vals = [];
    }
    get size() {
        return this.vals.length;
    }
    push(k, v) {
        const K = this.keys;
        const V = this.vals;
        let i = V.length;
        K.push(k);
        V.push(v);
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (K[p] <= k) {
                break;
            }
            K[i] = K[p];
            V[i] = V[p];
            i = p;
        }
        K[i] = k;
        V[i] = v;
    }
    pop() {
        const K = this.keys;
        const V = this.vals;
        const top = V[0];
        const k = K.pop();
        const v = V.pop();
        const n = V.length;
        if (n) {
            let i = 0;
            for (;;) {
                let c = 2 * i + 1;
                if (c >= n) {
                    break;
                }
                if (c + 1 < n && K[c + 1] < K[c]) {
                    c++;
                }
                if (K[c] >= k) {
                    break;
                }
                K[i] = K[c];
                V[i] = V[c];
                i = c;
            }
            K[i] = k;
            V[i] = v;
        }
        return top;
    }
}

function astar(g, src, dst, weight) {
    const round = ++g.round;
    const { dist, prevEdge, stamp, closed, off, to, time_s, node_lon, node_lat } = g;
    const burden = g.burden;
    const scale = weight / g.head.burden_scale;
    const tx = node_lon[dst];
    const ty = node_lat[dst];
    const h = v => Math.hypot((node_lon[v] - tx) * MX, (node_lat[v] - ty) * MY) / VMAX;
    const heap = new Heap();
    stamp[src] = round;
    dist[src] = 0;
    prevEdge[src] = -1;
    heap.push(h(src), src);
    let settled = 0;
    while (heap.size) {
        const u = heap.pop();
        if (closed[u] === round) {
            continue;
        }
        closed[u] = round;
        settled++;
        if (u === dst) {
            break;
        }
        const du = dist[u];
        for (let e = off[u]; e < off[u + 1]; e++) {
            const v = to[e];
            if (closed[v] === round) {
                continue;
            }
            const nd = du + time_s[e] * (1 + scale * burden[e]);
            if (stamp[v] !== round || nd < dist[v]) {
                stamp[v] = round;
                dist[v] = nd;
                prevEdge[v] = e;
                heap.push(nd + h(v), v);
            }
        }
    }
    if (closed[dst] !== round) {
        return null;
    }
    // 간선의 출발 노드를 찾기 위해 off에서 이진 탐색
    const fromOf = e => {
        let lo = 0;
        let hi = g.nodes - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (off[mid] <= e) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        return lo;
    };
    const edges = [];
    for (let v = dst; v !== src;) {
        const e = prevEdge[v];
        edges.push(e);
        v = fromOf(e);
    }
    edges.reverse();
    return { edges, settled };
}

// ---------------------------------------------------------------- 링크 형상 (타일에서)
const tileCache = new Map();
const TILE_CACHE_MAX = 120;

function tileLinks(key) {
    if (tileCache.has(key)) {
        const v = tileCache.get(key);
        tileCache.delete(key);
        tileCache.set(key, v);
        return v;
    }
    const file = path.join(TILE_DIR, `${key}.jsonl.gz`);
    const links = new Map();
    if (fs.existsSync(file)) {
        const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
        for (const line of text.split('\n')) {
            if (!line) {
                continue;
            }
            const r = JSON.parse(line);
            const parts = links.get(r[0]) || [];
            parts[r[6] || 0] = r[1];
            links.set(r[0], parts);
        }
    }
    tileCache.set(key, links);
    if (tileCache.size > TILE_CACHE_MAX) {
        tileCache.delete(tileCache.keys().next().value);
    }
    return links;
}

function linkGeometry(id, lon, lat) {
    const tx = Math.floor(lon * 10);
    const ty = Math.floor(lat * 10);
    for (const [dx, dy] of [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, 1], [-1, 1], [1, -1]]) {
        const parts = tileLinks(`${tx + dx}_${ty + dy}`).get(id);
        if (parts) {
            return parts.filter(Boolean).flat();
        }
    }
    return null;
}

// 카카오 길찾기 응답과 같은 모양으로 만들어 기존 점수 계산(scoreRoute)에 그대로 넣습니다.
function toKakaoShape(g, edges, src) {
    const roads = [];
    let distance = 0;
    let duration = 0;
    let node = src;
    for (const e of edges) {
        const id = String(Math.round(g.link_id[e]));
        const coords = linkGeometry(id, g.node_lon[node], g.node_lat[node]);
        if (!coords || coords.length < 2) {
            throw new Error(`링크 ${id} 형상을 찾지 못했습니다.`);
        }
        const len = g.len_m[e];
        const sec = g.time_s[e];
        distance += len;
        duration += sec;
        roads.push({ name: '', distance: Math.round(len), duration: Math.round(sec), vertexes: coords.flat(), link_id: id });
        node = g.to[e];
    }
    return {
        result_code: 0,
        result_msg: 'SafeRoute 자체 경로',
        summary: { distance: Math.round(distance), duration: Math.round(duration) },
        sections: [{ distance: Math.round(distance), duration: Math.round(duration), roads }]
    };
}

function overlap(a, b) {
    const sa = new Set(a);
    let common = 0;
    for (const e of b) {
        if (sa.has(e)) {
            common++;
        }
    }
    return common / Math.max(1, Math.min(a.length, b.length));
}

// 출발·도착({x: lon, y: lat})에서 위험 가중치별 자체 경로 후보를 만듭니다.
function safeRoutes(origin, destination, weights = WEIGHTS) {
    const g = loadGraph();
    const from = nearestNode(g, Number(origin.x), Number(origin.y));
    const to = nearestNode(g, Number(destination.x), Number(destination.y));
    if (!from || !to) {
        throw new Error('출발지나 도착지 근처(1.5km 안)에 자체 길찾기용 도로가 없습니다.');
    }
    if (from.node === to.node) {
        throw new Error('출발지와 도착지가 같은 도로 지점에 붙었습니다.');
    }
    const out = [];
    for (const plan of weights) {
        const t0 = Date.now();
        const found = astar(g, from.node, to.node, plan.weight);
        if (!found) {
            continue;
        }
        if (out.some(r => overlap(r.edges, found.edges) >= SAME_ROUTE_OVERLAP)) {
            continue;
        }
        out.push({ ...plan, edges: found.edges, settled: found.settled, ms: Date.now() - t0,
            route: toKakaoShape(g, found.edges, from.node) });
    }
    return { routes: out, snap: { origin_m: Math.round(from.distance_m), destination_m: Math.round(to.distance_m) } };
}

module.exports = { loadGraph, nearestNode, astar, safeRoutes, WEIGHTS };
