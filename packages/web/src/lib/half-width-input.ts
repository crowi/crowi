import type { ChangeEvent, CompositionEvent } from 'react';

const toHalfWidth = (value: string): string => value.normalize('NFKC');

/**
 * Handlers for a code typed with a Japanese input method left on: full-width
 * characters become half-width. Text still being composed is left as it is,
 * because rewriting it would break the composition.
 */
export function halfWidthInput(setValue: (value: string) => void) {
  return {
    onChange: (e: ChangeEvent<HTMLInputElement>) => {
      const { value } = e.target;
      setValue((e.nativeEvent as InputEvent).isComposing ? value : toHalfWidth(value));
    },
    onCompositionEnd: (e: CompositionEvent<HTMLInputElement>) => setValue(toHalfWidth(e.currentTarget.value)),
  };
}
