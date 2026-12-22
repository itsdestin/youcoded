// ios-main.ts — entry point of the backend inside the iPhone app.
//
// Started by ios/YouCoded/NodeRunner.swift from one bundle (ios/runtime/build-backend.mjs). Imports
// are hoisted, so the backend is `require`d only after the Node gaps are filled.
import { installIosCompat, installInProcessGuards } from './ios-compat';

installIosCompat();
installInProcessGuards();
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the fills on purpose
require('./headless-main');
