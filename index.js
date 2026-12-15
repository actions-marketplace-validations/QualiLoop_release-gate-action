import { githubIo, main } from './gate.js';

process.exitCode = await main(process.env, githubIo(process.env));
