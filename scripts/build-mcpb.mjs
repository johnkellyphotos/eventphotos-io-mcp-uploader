#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDirectory = path.join(root, 'build');
const stage = path.join(buildDirectory, 'mcpb');
const downloads = path.join(buildDirectory, 'mcpb-downloads');
const isWindows = process.platform === 'win32';
const npm = isWindows ? 'npm.cmd' : 'npm';
const mcpb = path.join(root, 'node_modules', '.bin', isWindows ? 'mcpb.cmd' : 'mcpb');
const BUNDLED = ['manifest.json', 'package.json', 'package-lock.json', 'README.md', 'LICENSE', 'dist'];
const KEYRING = '@napi-rs/keyring';
const KEYRING_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64-msvc', 'win32-arm64-msvc', 'linux-x64-gnu', 'linux-arm64-gnu'];
const INTEGRITY_ALGORITHM = 'sha512';

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

function run(command, args, cwd) {
    execFileSync(command, args, { cwd, stdio: 'inherit', shell: isWindows });
}

function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exit(1);
}

const packageJson = readJson(path.join(root, 'package.json'));
const manifest = readJson(path.join(root, 'manifest.json'));
if (manifest.version !== packageJson.version) {
    fail(`manifest.json version ${manifest.version} does not match package.json version ${packageJson.version}.`);
}
if (!existsSync(path.join(root, 'dist', 'index.js'))) {
    fail('dist/index.js is missing: run npm run build first.');
}

rmSync(stage, { recursive: true, force: true });
rmSync(downloads, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
mkdirSync(downloads, { recursive: true });
for (const entry of BUNDLED) {
    cpSync(path.join(root, entry), path.join(stage, entry), { recursive: true });
}

run(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);

const lockedPackages = readJson(path.join(root, 'package-lock.json')).packages;
for (const platform of KEYRING_PLATFORMS) {
    const name = `${KEYRING}-${platform}`;
    const target = path.join(stage, 'node_modules', name);
    if (existsSync(target)) {
        continue;
    }
    const locked = lockedPackages[`node_modules/${name}`];
    if (locked?.version === undefined || locked.integrity?.startsWith(`${INTEGRITY_ALGORITHM}-`) !== true) {
        fail(`${name} has no ${INTEGRITY_ALGORITHM} integrity in package-lock.json.`);
    }
    run(npm, ['pack', `${name}@${locked.version}`, '--pack-destination', downloads, '--silent'], root);
    const tarball = readdirSync(downloads).find((file) => file.startsWith(`napi-rs-keyring-${platform}-`) && file.endsWith('.tgz'));
    if (tarball === undefined) {
        fail(`Could not download ${name}@${locked.version}.`);
    }
    const integrity = `${INTEGRITY_ALGORITHM}-${createHash(INTEGRITY_ALGORITHM).update(readFileSync(path.join(downloads, tarball))).digest('base64')}`;
    if (integrity !== locked.integrity) {
        fail(`${tarball} does not match the ${INTEGRITY_ALGORITHM} integrity in package-lock.json; nothing was bundled.`);
    }
    mkdirSync(target, { recursive: true });
    run('tar', ['-xzf', path.join(downloads, tarball), '--strip-components=1', '-C', target], root);
}

run(mcpb, ['validate', path.join(stage, 'manifest.json')], root);
run(mcpb, ['pack', stage, path.join(buildDirectory, `${manifest.name}-${manifest.version}.mcpb`)], root);
rmSync(downloads, { recursive: true, force: true });
