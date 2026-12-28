#!/usr/bin/env bun
export {};
const callerPid = process.ppid;
const { dispatch } = await import("../src/cli/dispatch.js");

const exitCode = await dispatch(process.argv.slice(2), { callerPid });
process.exit(exitCode);
