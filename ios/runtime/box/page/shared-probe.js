// The second thread of host-worker.mjs's lendSharedMemory(): writes 7 into the memory it is handed. A real file,
// because a worker made from text in memory would not start inside the iPhone app's page (build 43, Destin's phone).
onmessage = (e) => { Atomics.store(new Int32Array(e.data), 0, 7); postMessage(1); };
