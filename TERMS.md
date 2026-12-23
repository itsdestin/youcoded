# YouCoded Terms of Service

**Effective date:** December 21, 2026

YouCoded ("YouCoded," "the app") is made and published by **Destin's Adventures, LLC**, an Arizona limited liability company ("the Company," "we," "our"). It is not affiliated with Anthropic. The app is open source and free.

These Terms apply to your use of the YouCoded desktop, Android and iPhone applications, the marketplace and theme registries (`wecoded-marketplace`, `wecoded-themes`), the marketplace Worker backend, the multiplayer game backend, and any other software or service distributed under the YouCoded name (together, the **"Services"**).

If you don't agree to these Terms, please don't use the Services. By using them, you accept these Terms.

---

## 1. The software itself

YouCoded-authored software is open source. Each repository has its own LICENSE file. **Those licenses govern your rights to use, modify and redistribute the source code and bundled components.** In short:

- YouCoded-authored desktop, Android and shared React UI code is under the **MIT License**, unless stated otherwise.
- Bundled third-party programs, libraries, data and other components keep their own licenses. YouCoded's MIT license does not relicense them.
  - Android includes Alpine runtime components (including GPL/LGPL-licensed programs and libraries), modified musl and npm dependencies.
  - The iPhone app also includes open-source parts, among them Node.js, React, Pyodide, and a small Linux system (the Linux kernel through unkernel, and an Alpine Linux image with BusyBox, musl and other programs). The app's **About** screen lists each part, its license and where its source lives.
  - For the parts under the GNU GPL, LGPL or Mozilla Public License, including the Linux kernel, BusyBox and Pyodide, we publish the complete source exactly as built, with the build scripts and settings. It is the **source bundle attached to each iPhone release** on GitHub (linked from the app's **About** screen), for every version of the app. It is free to download, and we will keep it available for at least three years after we last distribute that version. If you cannot download it, write to support@youcoded.ai and we will send you a copy for no more than the cost of sending it.
  - Programs the iPhone app downloads the first time you use them (see Section 4) are distributed by Alpine Linux, whose source is published at gitlab.alpinelinux.org/alpine/aports and in Alpine's source mirrors.
  - Each release's component inventory, preserved notices and corresponding-source materials are also available for Android.
- Claude Code is third-party proprietary software governed by its own terms, not YouCoded's MIT license.
- The marketplace and theme registries (`wecoded-marketplace`, `wecoded-themes`) are under the **Apache License 2.0**.
- Bundled plugins each have their own license. Check the relevant repository.

Nothing in these Terms reduces or replaces the rights those open-source licenses give you. These Terms cover separate things: the **services** we host, the **content** you submit, and the **liability** limits that the open-source licenses already disclaim.

---

## 2. The iPhone app is a test version

For now, the iPhone app is shared through Apple's TestFlight, a testing program run by Apple. It may have bugs, change, lose your data on the phone, or stop working with little or no notice. Please do not rely on it for important work. Apple's TestFlight terms also apply to you, and TestFlight builds expire. We may end the test at any time.

If you send feedback, screenshots or crash reports through TestFlight, you give us permission to use them, without payment, to fix and improve YouCoded. Please do not include anything private in a screenshot.

---

## 3. Eligibility

YouCoded is not directed at children under 13, and you must be at least 13 to use the Services. On the iPhone app you must also be at least the age shown on the app's App Store listing. The AI services you connect have their own minimum ages (many require 18), and you must meet them. If you are under the age of majority where you live (18 in most places), you may use the Services only with the permission of a parent or legal guardian, who agrees to these Terms for you.

We do not knowingly collect personal data from children under 13 (see [PRIVACY.md](./PRIVACY.md)). If you believe a child under 13 is using the Services, please contact us and we'll work with you to handle it.

---

## 4. Services we host

The app talks to a few small backend services:

- **Marketplace Worker:** a Cloudflare Worker at `wecoded-marketplace.workers.dev` (and related domains). It serves the plugin registry and accepts ratings and install pings.
- **Multiplayer game backend:** game rooms on YouCoded's own server (hosted by Cloudflare), used only during a game lobby or active game.
- **Analytics endpoint:** described in [PRIVACY.md](./PRIVACY.md). You can opt out at any time in the app.
- **Static registries:** theme and plugin registry data hosted on GitHub (`raw.githubusercontent.com`).
- **First-run downloads on iPhone:** on newer versions of iOS, the app contains a small Linux system. The first time it needs them, it downloads Claude Code (from claude.ai) and standard programs such as Git, Node and Python (from Alpine Linux's public package servers). We do not host these. They need an internet connection and some storage, and may change or become unavailable.

These services are best-effort. We may modify, throttle, suspend or discontinue any of them at any time, with or without notice. Because the app and registries are open source, anyone can fork and self-host a backend if they need guarantees we don't provide.

---

## 5. Acceptable use

When using the Services, you agree **not** to:

1. Attempt to access another user's data, account, GitHub identity or device.
2. Probe, scan or stress-test the Services beyond casual personal use, except for **good-faith security research** under [SECURITY.md](./SECURITY.md).
3. Submit malware, credential stealers, cryptominers, tracking pixels, obfuscated payloads, or any other code intended to harm users or extract data from them.
4. Submit content that infringes a third party's copyright, trademark, patent, trade secret or other intellectual property right; defames an identifiable person; violates someone's privacy; or is otherwise unlawful in the user's jurisdiction.
5. Use the Services to harass, threaten or stalk anyone.
6. Violate Anthropic's terms for Claude or Claude Code, or any other third-party terms for software or services YouCoded works with.
7. Misrepresent your identity when submitting content (for example, impersonating someone's GitHub identity or using a stolen account).
8. Circumvent rate limits, abuse-prevention measures or access controls.
9. Resell or commercially exploit the marketplace Worker, the analytics endpoint or the multiplayer game backend in ways that materially burden the project's costs.

If the Services are being abused, we may, at our discretion, remove content, revoke marketplace publish privileges, or block specific accounts or IPs. Open-source forks of the registries are not affected. Anyone is free to host their own.

---

## 6. User content (marketplace and themes)

When you submit a plugin to `wecoded-marketplace` or a theme to `wecoded-themes` (**"User Content"**), you represent and warrant that:

1. You created it yourself, or you have the right to submit it under this section.
2. It does not infringe any third party's rights, contain malware, violate any law, or break Section 5.
3. No agreement or restriction prevents you from submitting it.

**License you grant:** you grant YouCoded and users of the Services a perpetual, worldwide, non-exclusive, royalty-free, irrevocable license to use, copy, modify, host, distribute, sublicense and create derivative works of your User Content, to operate and distribute the Services and their associated open-source projects. The license attached to each registry repository (Apache 2.0; see its LICENSE) sets the terms downstream users receive your contribution under.

**You keep ownership of your User Content.** You can withdraw it by opening an issue, opening a PR that removes it, or emailing support@youcoded.ai, and we will pull it from the registry within a reasonable time. Copies already redistributed under Apache 2.0 cannot be retroactively unlicensed. That is how open source works.

**We do not pre-screen User Content** beyond automated CI checks (size limits, slug uniqueness, CSS-safety rules for themes, basic plugin-shape validation). A listing in the marketplace is not an endorsement of quality, safety or legality, and we do not warrant that user-submitted content is fit for any particular purpose.

---

## 7. Reporting infringement and abuse (DMCA and similar)

If you believe content in the marketplace, theme registry or any other part of the Services infringes your copyright or other rights, send a notice to:

- **Email:** support@youcoded.ai
- **Subject line:** `[YouCoded Takedown] <short description>`

A complete notice includes: identification of the work allegedly infringed; identification of the YouCoded content to remove (URL or registry slug); your contact information; a statement that you have a good-faith belief the use is not authorized; a statement under penalty of perjury that the information is accurate and that you are authorized to act for the rights-owner; and your physical or electronic signature.

We respond to good-faith notices in good faith and aim to act promptly. If we remove content based on a notice and you believe that was a mistake, you may submit a counter-notice with the corresponding details. We may forward notices and counter-notices to the original submitter so you can resolve the dispute directly.

This section is the YouCoded process for infringement claims under the DMCA's takedown framework. Our designated agent, registered with the U.S. Copyright Office (DMCA Designated Agent Directory registration DMCA-1079861), is:

- **Destin Moss**, Member, Destin's Adventures, LLC
- 14002 N 49th Ave, Unit 1023, Glendale, AZ 85306, United States
- support@youcoded.ai

Notices sent to that email address reach the designated agent.

---

## 8. Third-party content and services

The Services work with third-party software and services, including Anthropic's Claude and Claude Code, OpenAI and ChatGPT, Google's Antigravity, OpenRouter and its model providers, GitHub, Cloudflare, Google Drive, and user-configured providers, tools and integrations. **We are not responsible** for them. Their availability, behavior, data handling, retention and terms are governed by them, not us, and your use of them is governed by their terms and privacy policies. Disruptions in third-party services may affect the Services.

When you choose a cloud model or connected service, you authorize YouCoded to send the content needed for that request to that service. The service may retain or otherwise handle that content under its own policies, and YouCoded cannot control or delete records it holds. Local-model inference does not send an inference request to a cloud model provider. See [PRIVACY.md](./PRIVACY.md) for the data-flow details and the limits of that statement.

On the iPhone app, you connect your own accounts. Depending on your iOS version, that is a ChatGPT sign-in, an OpenRouter key, an Anthropic API key, or Claude Code running inside the app, which signs in through its own screens. Those accounts, keys and any charges belong to you and are between you and that provider. AI tools can send many requests, and charges can add up quickly, so check each provider's pricing and your limits. You are responsible for following each provider's terms, including its minimum age and rules on using your account in other apps, and for keeping your keys safe. Your sign-ins and keys stay on your phone (see [PRIVACY.md](./PRIVACY.md)). We do not provide, resell or pay for any AI service, and a provider can change or end its service without us.

Third-party trademarks (Anthropic, Claude, Claude Code, OpenAI, ChatGPT, Google, Antigravity, OpenRouter, GitHub, etc.) appear only to identify those products. They do not imply affiliation, endorsement or sponsorship.

---

## 9. The iPhone app and Apple

These Terms are our license agreement for the iPhone app. They are between you and us, not Apple. We, not Apple, are solely responsible for the app and its content. Apple's Media Services Terms also apply, but they are between you and Apple.

- **License.** We give you a non-transferable license to use the iPhone app on Apple-branded products you own or control, as Apple's usage rules allow. Nothing in these Terms or Apple's usage rules limits the rights the open-source licenses give you for the open-source parts of the iPhone app. Where they conflict, the open-source license wins for that part.
- **Support.** We alone provide maintenance and support (contact details in Section 19). Apple has no obligation whatsoever to furnish any maintenance or support.
- **Warranty.** If the app fails to meet an applicable warranty, you may tell Apple, and Apple may refund the purchase price (the app is free, so there is nothing to refund). To the maximum extent permitted by law, Apple has no other warranty obligation whatsoever for the app. Any other claim, loss, liability, damage, cost or expense from a failure to meet a warranty is our responsibility, as set out in these Terms.
- **Claims.** We, not Apple, handle any claim about the app or your use of it, including product liability, legal or regulatory compliance, consumer protection and privacy claims. Nothing in these Terms limits our liability to you beyond what applicable law allows.
- **Intellectual property claims.** If a third party claims the app infringes their intellectual property rights, we, not Apple, are solely responsible for investigating, defending, settling and discharging the claim.
- **Legal compliance.** You confirm that you are not in a country under a U.S. Government embargo or designated as a supporter of terrorism, and that you are not on any U.S. Government list of prohibited or restricted parties. You must follow U.S. export laws when using the app.
- **Third-party terms.** You must follow the third-party terms that apply when you use the app, such as your wireless data provider's terms and your AI providers' terms.
- **Third-party beneficiary.** Apple and its subsidiaries are third-party beneficiaries of these Terms for the iPhone app and may enforce them against you once you accept them.

---

## 10. Disclaimer of warranty

THE SERVICES AND ALL SOFTWARE DISTRIBUTED UNDER THE YOUCODED NAME ARE PROVIDED **"AS IS"** AND **"AS AVAILABLE,"** WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, NON-INFRINGEMENT, ACCURACY, OR THAT THE SERVICES WILL BE UNINTERRUPTED, ERROR-FREE, OR SECURE.

YouCoded is a small project run by one person. We make no promises about uptime, latency, support response times or feature stability. Major versions may break compatibility. Backends may be retired with limited notice. Bugs may exist that we never get to.

YOU USE THE SERVICES AT YOUR OWN RISK.

---

## 11. Limitation of liability

TO THE FULLEST EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT WILL YOUCODED, DESTIN'S ADVENTURES, LLC, ITS MEMBERS, OR ITS CONTRIBUTORS BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR ANY LOSS OF PROFITS, REVENUE, GOODWILL, USE, DATA, OR OTHER INTANGIBLE LOSSES, ARISING FROM OR RELATING TO YOUR USE OF, OR INABILITY TO USE, THE SERVICES, EVEN IF WE HAVE BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.

THE AGGREGATE LIABILITY OF YOUCODED, DESTIN'S ADVENTURES, LLC, ITS MEMBERS, AND ITS CONTRIBUTORS FOR ALL CLAIMS RELATED TO THE SERVICES, WHETHER IN CONTRACT, TORT, OR ANY OTHER THEORY, IS LIMITED TO **ONE HUNDRED U.S. DOLLARS (US $100)**, OR THE AMOUNT YOU PAID US FOR THE SERVICES IN THE TWELVE MONTHS BEFORE THE CLAIM AROSE, WHICHEVER IS GREATER. (Because YouCoded is free, this typically means $100.)

Some jurisdictions do not allow the exclusion or limitation of certain warranties or damages. If any limitation in this section is unenforceable in your jurisdiction, the remaining limitations stay in effect.

---

## 12. Indemnification

You agree to indemnify, defend and hold harmless YouCoded, Destin's Adventures, LLC, its members and its contributors from any claim, demand, loss or damage, including reasonable attorney's fees, arising from (a) User Content you submit, (b) your violation of these Terms, or (c) your violation of any third party's rights through your use of the Services.

We may assume the exclusive defense and control of any matter you would otherwise indemnify. If we do, you agree to cooperate with our defense.

---

## 13. Termination

You may stop using the Services at any time. We may suspend or terminate your access (in whole or in part) at any time if we believe you have violated these Terms, or if continuing to provide it creates risk for the project or other users. Sections 6 (license you grant), 7 (takedown), 10 (warranty disclaimer), 11 (limitation of liability), 12 (indemnification), 14 (modifications), 16 (governing law), 17 (disputes) and 18 (general) survive termination.

---

## 14. Changes to these Terms

We may update these Terms. When we do, we'll change the **Effective date** at the top and push the new file to the YouCoded repository. The current version is always at `https://github.com/itsdestin/youcoded/blob/master/TERMS.md`. Where practical, we'll flag material changes in the in-app announcement system. If you keep using the Services after changes take effect, you accept the new Terms.

---

## 15. No agency, employment or partnership

Nothing in these Terms creates an employment relationship, partnership, joint venture, agency or fiduciary relationship between you and YouCoded. Contributors to the open-source repositories are independent contributors, not agents or employees.

---

## 16. Governing law

These Terms are governed by the laws of the **State of Arizona, United States**, without regard to its conflict-of-laws rules. The United Nations Convention on Contracts for the International Sale of Goods does not apply.

---

## 17. Disputes

Any dispute arising out of or relating to these Terms or the Services will be resolved exclusively in the **state or federal courts located in Maricopa County, Arizona**, and you consent to personal jurisdiction in those courts. To the extent permitted by applicable law, you and YouCoded each waive the right to a jury trial and the right to take part in class actions related to the Services. Claims must be brought individually.

If you are a consumer in a jurisdiction that gives you a non-waivable right to bring claims in your local courts under local law, nothing in this section overrides that right, and nothing in these Terms overrides your local consumer law.

---

## 18. General

- **Severability.** If any part of these Terms is found unenforceable, the rest stays in effect, and the unenforceable part is replaced by the closest enforceable equivalent that reflects the original intent.
- **No waiver.** Our failure to enforce a right under these Terms does not waive that right.
- **Assignment.** You may not assign these Terms without our written consent. We may assign them to a successor entity (for example, if the project is transferred to another company or a non-profit).
- **Entire agreement.** These Terms, the Privacy Policy and the open-source licenses attached to the relevant repositories are the entire agreement between you and YouCoded about the Services. They supersede any prior agreements on the same subject.

---

## 19. Contact

Destin's Adventures, LLC, Arizona, United States.

- **Phone:** (480) 442-0530
- **Email:** support@youcoded.ai
- **Source:** https://github.com/itsdestin/youcoded
- **Privacy questions:** see [PRIVACY.md](./PRIVACY.md)
- **Security issues:** see [SECURITY.md](./SECURITY.md)
