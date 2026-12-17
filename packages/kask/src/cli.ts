#!/usr/bin/env node
import { execute } from "crustjs";
import { createApp } from "./app";
import { normalizeCliArgv } from "./argv";

const app = createApp();

await execute(app, { argv: normalizeCliArgv(process.argv.slice(2)) });
