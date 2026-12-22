// The second thread of lendSharedMemory(): writes 7 into the memory. A real file because an iPhone
// app's page cannot start a worker from text.
onmessage = (e) => { Atomics.store(new Int32Array(e.data), 0, 7); postMessage(1); };
