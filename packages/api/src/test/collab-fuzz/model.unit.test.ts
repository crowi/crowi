import { Generation, gapsOf, removableFrom, Violation, wordsOf, wordText } from './model';
import { generate, type Schedule, shorten } from './schedule';

const kindOf = (run: () => void): string => {
  try {
    run();
  } catch (err) {
    if (err instanceof Violation) return err.kind;
    throw err;
  }
  return 'none';
};

describe('the model of a page', () => {
  const startedWith = (text: string): Generation => {
    const generation = new Generation(1);
    generation.startWith(text, null);
    return generation;
  };
  const typed = (generation: Generation, id: string): void => {
    generation.typed(id);
    generation.confirmed([id], []);
  };

  it('reads words back whatever the filler, and only offers places between them', () => {
    const text = [0, 1, 2, 3, 4, 5].map((i) => wordText(`1.${i}`, i)).join('');
    expect(wordsOf(text)).toEqual(['1.0', '1.1', '1.2', '1.3', '1.4', '1.5']);
    for (const gap of gapsOf(text)) expect(wordsOf(`${text.slice(0, gap)}{2.0}${text.slice(gap)}`)).toHaveLength(7);
  });

  it('tells a doubled, a foreign, a broken and a misplaced word', () => {
    const generation = startedWith('{b0}{b1}');
    typed(generation, '3.0');
    typed(generation, '3.1');
    expect(kindOf(() => generation.checkComplete('{b0}{3.0}{3.1}{b1}', ''))).toBe('none');
    expect(kindOf(() => generation.checkShape('{b0}{b1}{b0}{b1}', ''))).toBe('duplicate');
    expect(kindOf(() => generation.checkShape('{b0}{b1}{9.0}', ''))).toBe('foreign');
    expect(kindOf(() => generation.checkShape('{b0}{b', ''))).toBe('garbled');
    expect(kindOf(() => generation.checkShape('{3.1}{3.0}', ''))).toBe('order');
  });

  it('misses a confirmed word and a confirmed deletion, and leaves the unconfirmed ones open', () => {
    const generation = startedWith('{b0}{b1}');
    generation.typed('3.0');
    expect(kindOf(() => generation.checkComplete('{b0}{b1}', ''))).toBe('none');
    generation.confirmed(['3.0'], []);
    expect(kindOf(() => generation.checkComplete('{b0}{b1}', ''))).toBe('lost');
    generation.deleted('b0');
    expect(kindOf(() => generation.checkComplete('{b0}{b1}{3.0}', ''))).toBe('none');
    generation.confirmed([], ['b0']);
    expect(kindOf(() => generation.checkComplete('{b0}{b1}{3.0}', ''))).toBe('undeleted');
    expect(kindOf(() => generation.checkComplete('{b1}{3.0}', ''))).toBe('none');
  });

  it('a SIGKILL excuses only what was not known to be stored, and an hour only what nothing but the journal had', () => {
    const generation = startedWith('{b0}');
    for (const id of ['1.0', '2.0', '3.0']) typed(generation, id);
    generation.killed(
      (id) => id !== '3.0',
      (id) => id === 'b0' || id === '1.0',
    );
    expect(kindOf(() => generation.checkComplete('{b0}{1.0}{2.0}', ''))).toBe('none');
    expect(kindOf(() => generation.checkComplete('{b0}{1.0}', ''))).toBe('lost');
    generation.journalExpired(
      () => false,
      (id) => id === 'b0' || id === '1.0',
      false,
    );
    expect(kindOf(() => generation.checkComplete('{b0}{1.0}', ''))).toBe('none');
    expect(kindOf(() => generation.checkComplete('{b0}', ''))).toBe('lost');
  });

  it('a word that a server loaded after the SIGKILL has to outlive the journal', () => {
    const generation = startedWith('{b0}');
    typed(generation, '1.0');
    const stored = (id: string): boolean => id === 'b0';
    generation.killed(() => true, stored);
    generation.seen('{b0}{1.0}');
    expect(kindOf(() => generation.journalExpired((id) => id === '1.0', stored, false))).toBe('none');
    expect(kindOf(() => generation.journalExpired(() => false, stored, false))).toBe('lost');
  });

  it('so does one that a server stopped in order with', () => {
    const generation = startedWith('{b0}');
    typed(generation, '1.0');
    expect(
      kindOf(() =>
        generation.journalExpired(
          () => false,
          (id) => id === 'b0',
          false,
        ),
      ),
    ).toBe('lost');
  });

  describe('a word that was journalled', () => {
    const body = (id: string): boolean => id === 'b0';
    const journalled = (): Generation => {
      const generation = startedWith('{b0}');
      typed(generation, '1.0');
      generation.settled(['1.0'], [], false, () => true);
      return generation;
    };

    it('is missed right after the SIGKILL that lost its row', () => {
      expect(kindOf(() => journalled().killed(body, body))).toBe('lost');
    });

    it('is excused once its row has expired and only an open document had it', () => {
      const generation = journalled();
      generation.journalExpired((id) => id === '1.0', body, false);
      expect(kindOf(() => generation.killed(body, body))).toBe('none');
      expect(kindOf(() => generation.checkComplete('{b0}', ''))).toBe('none');
    });

    it('is still missed when the journal refused another one before', () => {
      const generation = startedWith('{b0}');
      typed(generation, '1.0');
      generation.settled(['1.0'], [], true, body);
      typed(generation, '2.0');
      generation.settled(['1.0', '2.0'], [], false, (id) => id !== '1.0');
      expect(kindOf(() => generation.killed((id) => id !== '1.0', body))).toBe('none');
      expect(kindOf(() => generation.checkComplete('{b0}{2.0}', ''))).toBe('none');
      expect(kindOf(() => generation.killed(body, body))).toBe('lost');
    });
  });

  it('a write that was turned down may leave nothing of itself behind, and takes nothing away', () => {
    const generation = startedWith('{b0}{b1}');
    generation.typed('a1');
    generation.deleted('b0');
    generation.refused(['a1'], ['b0']);
    expect(kindOf(() => generation.checkComplete('{b0}{b1}', ''))).toBe('none');
    expect(kindOf(() => generation.checkComplete('{a1}{b0}{b1}', ''))).toBe('foreign');
    expect(kindOf(() => generation.checkComplete('{b1}', ''))).toBe('lost');
  });

  it('only offers to take out words that do not stand side by side', () => {
    expect(removableFrom('{1.0}{1.1} {1.2}\n{1.3}').map(({ id }) => id)).toEqual(['1.2', '1.3']);
  });

  it('a deletion of everything may be undone until a text is stored again, and not after', () => {
    const generation = startedWith('{b0}');
    generation.deleted('b0');
    generation.confirmed([], ['b0']);
    generation.emptied();
    expect(kindOf(() => generation.checkComplete('{b0}', ''))).toBe('none');
    typed(generation, '1.0');
    generation.refilled('{1.0}');
    expect(kindOf(() => generation.checkComplete('{1.0}', ''))).toBe('none');
    expect(kindOf(() => generation.checkComplete('{b0}{1.0}', ''))).toBe('undeleted');
  });
});

describe('a sequence', () => {
  const options = { mode: 'serial', steps: [20, 40], maxReplicas: 3 } as const;

  it('is the same for the same seed', () => {
    expect(generate(7, options)).toEqual(generate(7, options));
    expect(generate(7, options)).not.toEqual(generate(8, options));
  });

  it('has the same other steps with edits and without', () => {
    const edited = (seed: number): Schedule => generate(seed, options);
    const plain = (seed: number): Schedule => generate(seed, { ...options, without: new Set(['edit'] as const) });
    for (let seed = 0; seed < 50; seed += 1) {
      const { steps } = plain(seed);
      expect(edited(seed).steps.filter((step) => step.n <= steps.length)).toEqual(steps);
    }
    expect(edited(7).steps.some((step) => step.op === 'edit')).toBe(true);
  });

  it('keeps to the number of servers and of restarts it is given', () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const schedule = generate(seed, { ...options, replicas: 2, maxRestarts: 1 });
      expect(schedule.start).toMatchObject({ replicas: 2, redis: true });
      expect(schedule.steps.filter((step) => step.op === 'kill' || step.op === 'term').length).toBeLessThanOrEqual(1);
    }
  });

  it('is shortened to the steps it cannot fail without', async () => {
    const schedule = generate(7, options);
    const needed = [schedule.steps[3].n, schedule.steps[11].n];
    const fails = async (candidate: Schedule): Promise<boolean> => needed.every((n) => candidate.steps.some((step) => step.n === n));
    const short = await shorten(schedule, fails);
    expect(short.steps.map((step) => step.n)).toEqual(needed);
  });
});
