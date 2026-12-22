// Vite emits these as worker assets; a constructor import avoids import.meta under the CommonJS type check.
declare module '*?worker' {
  const WorkerConstructor: { new(options?: WorkerOptions): Worker };
  export default WorkerConstructor;
}
