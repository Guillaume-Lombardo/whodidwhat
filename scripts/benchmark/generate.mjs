import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

const seed = Number(process.argv[2]);
const pairs = Number(process.argv[3]);
if (!Number.isInteger(seed) || !Number.isInteger(pairs)) throw new Error('Missing seed or pairs');

// Mulberry32. Keep all random choices and the commit clock local to this process.
let state = seed;
function pick(count) {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), state | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * count);
}

function data(text) {
  return `data ${Buffer.byteLength(text)}\n${text}\n`;
}

function put(path, text) {
  return `M 100644 inline ${path}\n${data(text)}`;
}

let mark = 0;
function commit(branch, parent, author, changes, merge) {
  mark++;
  return (
    `commit refs/heads/${branch}\nmark :${mark}\n` +
    `committer Dev ${author} <dev${author}@example.org> ${1609459200 + mark * 3600} +0000\n` +
    data(`${branch} ${mark} seed ${seed}\n`) +
    (parent ? `from :${parent}\n` : '') +
    (merge ? `merge :${merge}\n` : '') +
    changes +
    '\n'
  );
}

function* history() {
  const files = Array.from({ length: 400 }, (_, i) => {
    const ext = ['ts', 'py', 'js', 'rb'][i % 4];
    const path = `${i % 20 ? 'src' : 'vendor'}/module${i % 13}/file${i}.${ext}`;
    const length = i >= 396 ? 3000 : 20 + pick(220);
    const lines = Array.from({ length }, (_, j) => `value_${i}_${j} = ${pick(10000)}\n`);
    return { path, lines };
  });
  const render = (file) => put(file.path, file.lines.join(''));
  const binary = (i) => put(`assets/${i % 5}.bin`, `\0binary-${i}`);
  const config = (version) => put('src/version.ts', `export const version = "${version}";\n`);
  yield commit(
    'main',
    0,
    0,
    files.map(render).join('') +
      config('initial') +
      Array.from({ length: 5 }, (_, i) => binary(i)).join(''),
  );
  for (let i = 0; i < pairs; i++) {
    // Two branches share a base. Keep edits disjoint except for explicit conflicts.
    const base = mark;
    const used = new Set();
    const conflict = i % 25 === 0;
    const depth = 1 + pick(3);
    const tips = [];
    for (const side of ['left', 'right']) {
      const author = pick(12);
      let parent = base;
      let changes = '';
      for (let j = 0; j < (side === 'left' ? depth : 4 - depth); j++) {
        let file;
        do {
          file = files[pick(pick(4) ? files.length : 40)];
        } while (used.has(file));
        used.add(file);
        file.lines.splice(pick(file.lines.length), 1, `edit_${mark} = ${pick(10000)}\n`);
        if (pick(4) === 0) file.lines.push(`extra_${mark} = ${i}\n`);
        const edit = render(file) + (conflict && j === 0 ? config(`${side}-${i}`) : '');
        yield commit(side, parent, author, edit);
        changes += edit;
        parent = mark;
      }
      tips.push({ parent, changes });
    }
    const [left, right] = tips;
    yield commit('main', base, pick(12), left.changes, left.parent);
    if (conflict) right.changes += config(`resolved-${i}`);
    yield commit('main', mark, pick(12), right.changes, right.parent);
    if (i % 2 === 0) {
      const file = files[pick(files.length)];
      const path = `lib/moved${i}.${file.path.split('.').at(-1)}`;
      let changes = '';
      switch (i % 10) {
        case 0:
          changes = `R ${file.path} ${path}\n`;
          file.path = path;
          break;
        case 2:
          changes = `D ${file.path}\n`;
          file.path = path;
          file.lines = Array.from({ length: 50 + pick(100) }, (_, j) => `new_${i}_${j} = ${j}\n`);
          break;
        default:
          file.lines.push(`patch_${i} = ${i}\n`);
          if (i % 10 === 4) changes = binary(5 + Math.floor(i / 10));
      }
      yield commit('main', mark, pick(12), changes + render(file));
    }
  }
  yield 'done\n';
}

const git = spawn('git', ['--git-dir=.', 'fast-import', '--quiet', '--done'], {
  stdio: ['pipe', 'inherit', 'inherit'],
});
const [exit] = await Promise.all([once(git, 'close'), pipeline(history(), git.stdin)]);
if (exit[0] !== 0) throw new Error(`fast-import failed: ${exit}`);
