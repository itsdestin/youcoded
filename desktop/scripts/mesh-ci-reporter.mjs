// Test-copy branch only. Writes every failure with its message as it happens, so a run that is
// cut off by its time limit still says what failed and which files never finished.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.MESH_CI_LOG || 'mesh-ci.jsonl';
const put = (o) => fs.appendFileSync(OUT, `${JSON.stringify(o)}\n`);
const rel = (p) => path.relative(process.cwd(), p).replace(/\\/g, '/');
const said = (errors) => (errors || []).map((e) => e.message).join(' | ').replace(/\s+/g, ' ').slice(0, 700);

export default class MeshCiReporter {
  onTestRunStart(specifications) {
    put({ planned: specifications.map((s) => rel(s.moduleId)) });
  }

  // WHY: the run's planned list holds every machine's files, so only the files queued here, and whether
  // the run reached its end, say what this machine left unfinished.
  onTestModuleQueued(module) {
    put({ queued: rel(module.moduleId) });
  }

  onTestRunEnd(modules, errors) {
    for (const e of errors || []) put({ failed: '(run)', test: '(outside any test)', why: said([e]) });
    put({ ended: modules.length });
  }

  onTestCaseResult(test) {
    const r = test.result();
    if (r.state !== 'failed') return;
    put({ failed: rel(test.module.moduleId), test: test.fullName, why: said(r.errors) });
  }

  onTestSuiteResult(suite) {
    const errors = suite.errors();
    if (errors.length) put({ failed: rel(suite.module.moduleId), test: suite.fullName, why: said(errors) });
  }

  onTestModuleEnd(module) {
    const errors = module.errors();
    if (errors.length) put({ failed: rel(module.moduleId), test: '(file)', why: said(errors) });
    const all = [...module.children.allTests()];
    const count = (s) => all.filter((t) => t.result().state === s).length;
    put({ done: rel(module.moduleId), passed: count('passed'), failed_n: count('failed'), skipped: count('skipped'), ms: Math.round(module.diagnostic().duration) });
  }
}
