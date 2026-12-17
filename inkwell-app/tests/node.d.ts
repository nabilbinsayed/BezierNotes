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

declare module 'node:fs' {
  const fs: any;
  export default fs;
}

declare module 'node:path' {
  const path: any;
  export default path;
}

declare module 'node:vm' {
  const vm: any;
  export default vm;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}
