// One place for "now", so tests can run the rules at 7:00pm on a Sunday.
let source: () => Date = () => new Date();

export function now(): Date {
  return source();
}

export function setClock(fn: (() => Date) | Date | null): void {
  if (fn === null) source = () => new Date();
  else if (fn instanceof Date) {
    const fixed = fn;
    source = () => new Date(fixed.getTime());
  } else source = fn;
}
