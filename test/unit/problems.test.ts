import { describe, expect, it } from 'vitest';
import { Problem, Problems } from '../../src/ui/problems';

const hooks: Problem = { id: 'hooks', title: 'Hooks are not installed', detail: 'Click to install.' };

function setup() {
  const logged: string[] = [];
  let changes = 0;
  const problems = new Problems({ info() {}, warn() {}, error: (m) => logged.push(m) }, () => changes++);
  return { problems, logged, changes: () => changes };
}

describe('Problems', () => {
  it('lists, logs and announces a new problem', () => {
    const { problems, logged, changes } = setup();
    problems.set(hooks);
    expect(problems.list()).toEqual([hooks]);
    expect(logged).toEqual(['Hooks are not installed. Click to install.']);
    expect(changes()).toBe(1);
  });

  it('ignores the same problem reported again', () => {
    const { problems, logged, changes } = setup();
    problems.set(hooks);
    problems.set({ ...hooks });
    expect(logged).toHaveLength(1);
    expect(changes()).toBe(1);
  });

  it('replaces a problem with the same id when its text changes', () => {
    const { problems, changes } = setup();
    problems.set(hooks);
    problems.set({ ...hooks, detail: 'The settings file is not valid JSON.' });
    expect(problems.list()).toHaveLength(1);
    expect(problems.list()[0].detail).toBe('The settings file is not valid JSON.');
    expect(changes()).toBe(2);
  });

  it('clears a problem, and only announces it when there was one', () => {
    const { problems, changes } = setup();
    problems.clear('hooks');
    expect(changes()).toBe(0);
    problems.set(hooks);
    problems.clear('hooks');
    expect(problems.list()).toEqual([]);
    expect(changes()).toBe(2);
  });
});
