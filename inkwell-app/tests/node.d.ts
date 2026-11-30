declare module 'node:test' {
  const test: {
    (name: string, fn: () => any): void;
    describe?: (name: string, fn: () => any) => void;
  };
  export function describe(name: string, fn: () => any): void;
  export function it(name: string, fn: () => any): void;
  export function beforeEach(fn: () => any): void;
  export function afterEach(fn: () => any): void;
  export default test;
}

declare module 'node:assert/strict' {
  const assert: any;
  export default assert;
}
