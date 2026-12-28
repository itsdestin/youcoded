// One question for every screen that offers project files.
import { getCapabilities } from './platform';

/** Can this device keep project files in step? They are kept with git, which the iPhone app cannot start. Where it
 *  cannot, nothing on screen offers it. Only a definite "no" hides anything. */
export const canKeepProjectFiles = (): boolean => getCapabilities().programs !== false;
