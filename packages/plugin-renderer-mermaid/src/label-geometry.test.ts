import { MermaidRenderPool } from './render-engine';

describe('label geometry', () => {
  const pool = new MermaidRenderPool({ poolSize: 1 });
  afterAll(() => pool.shutdown());

  const num = (tag: string, name: string) => Number(new RegExp(`\\s${name}="([^"]+)"`).exec(tag)?.[1]);

  it('centres the background of an edge label on its text', async () => {
    const svg = await pool.render('flowchart LR\n  A -->|Yes| B');
    // The text is anchored in the middle of x=0, so its background must be too.
    const label = /<rect class="background"[^>]*\swidth[^>]*>/.exec(svg)?.[0] ?? '';
    expect(num(label, 'x') + num(label, 'width') / 2).toBeCloseTo(0, 5);
  }, 30_000);

  it('makes a node tall enough for every row of its label', async () => {
    const height = async (label: string) => {
      const svg = await pool.render(`flowchart LR\n  A[${label}]`);
      return num(/<rect class="basic label-container"[^>]*>/.exec(svg)?.[0] ?? '', 'height');
    };
    expect(await height('one<br/>two<br/>three')).toBeGreaterThan((await height('one')) + 30);
  }, 30_000);

  it('wraps full-width text that Latin letters of the same length would fit on one row', async () => {
    const height = async (label: string) => {
      const svg = await pool.render(`flowchart LR\n  A[${label}]`);
      return num(/<rect class="basic label-container"[^>]*>/.exec(svg)?.[0] ?? '', 'height');
    };
    expect(await height('ログイン画面を表示する')).toBeGreaterThan((await height('abcdefghijk')) + 10);
  }, 30_000);
});
