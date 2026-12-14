#!/usr/bin/env node
import { createApp } from "./app";
import { normalizeCliArgv } from "./argv";

const app = createApp();

await app.execute({ argv: normalizeCliArgv(process.argv.slice(2)) });
