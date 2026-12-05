#!/usr/bin/env node
// Gives Lugn its own revocable Plex token through Plex's PIN sign-in.
// Usage: npm run plex:link -- --env-file <path>
import { runPlexLinkCli } from '../dist/runtime/plex-link.js';

process.exitCode = await runPlexLinkCli(process.argv.slice(2));
