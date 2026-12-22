import { FoldRow } from '../ui';

export function ContributionWalkthrough() {
  // The shared FoldRow: a fold opens inside its own box.
  return <FoldRow title="How contributing works">
    {/* Scrolls: the expanded steps would otherwise overflow the dialog and push its button off. */}
    <div id="contribution-walkthrough" className="space-y-3 pl-1 pr-2 text-sm text-fg-2 max-h-[46vh] scroll-mask relative overflow-y-auto overflow-x-hidden scrollbar-none">
      <p>You don’t need to know how to code. Start with an idea, like clearer wording or an easier-to-use screen.</p>
      <ol className="list-decimal ml-5 space-y-3">
        <li><strong className="font-medium text-fg">Describe your idea</strong><p>The assistant reads the project’s shared guidance and checks the roadmap with you.</p></li>
        <li><strong className="font-medium text-fg">Review the design</strong><p>Choose what should change before anything is built.</p></li>
        <li><strong className="font-medium text-fg">Try an isolated preview</strong><p>Your assistant’s own copy of the code keeps unfinished changes away from your installed app.</p></li>
        <li><strong className="font-medium text-fg">Check the result</strong><p>The assistant runs checks; you try the change and review what it does.</p></li>
        <li><strong className="font-medium text-fg">Choose whether to propose it</strong><p>Only your explicit approval sends a public proposal to GitHub. Maintainers decide whether to accept it.</p></li>
      </ol>
    </div>
  </FoldRow>;
}
