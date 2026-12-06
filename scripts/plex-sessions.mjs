#!/usr/bin/env node
// Prints what Lugn sees on the Plex server and how it maps each session.
// Usage: npm run plex:sessions -- [--config <path>] [--env-file <path>] [--titles]
import { runPlexSessionsCli } from '../dist/runtime/plex-sessions.js';

process.exitCode = await runPlexSessionsCli(process.argv.slice(2), process.env);
