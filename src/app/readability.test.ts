import { describe, expect, it } from 'vitest';
import examples from '../../../readability-examples.json';
import { contrast, contrastLabel, readablePair } from './theme';

describe('shared readability examples', () => {
  it('uses the unrounded 4.5:1 threshold and rounds shown values down', () => {
    for (const example of examples) {
      expect(readablePair(example.text, example.on)).toBe(example.ok);
      expect(contrastLabel(contrast(example.text, example.on))).toBe(example.shown);
    }
    expect(contrastLabel(4.49973)).toBe('4.49');
    expect(readablePair('#f6b060', '#065940')).toBe(false);
  });
});
