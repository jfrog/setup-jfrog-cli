import * as core from '@actions/core';
import * as toolCache from '@actions/tool-cache';
import { createHash } from 'crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OidcUtils } from '../src/oidc-utils';
import { Utils } from '../src/utils';

jest.mock('@actions/core');
jest.mock('@actions/tool-cache');

describe('Direct CLI download', () => {
    const version = '2.137.0';
    const url = 'https://mirror.example.org/tools/jf';
    const bytes = 'test CLI';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const cache = jest.mocked(toolCache);
    const credentials = { jfrogUrl: 'https://example.jfrog.io', oidcAudience: '', oidcProviderName: 'github', accessToken: 'platform-only' };
    let root: string;
    let file: string;
    let inputs: Record<string, string>;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'setup-cli-'));
        file = join(root, 'download');
        writeFileSync(file, bytes);
        inputs = { version, 'download-url': url, 'download-sha256': sha256.toUpperCase() };
        jest.mocked(core.getInput).mockImplementation((name) => inputs[name] || '');
        cache.find.mockReturnValue('');
        cache.downloadTool.mockResolvedValue(file);
        jest.spyOn(OidcUtils, 'exchangeOidcToken').mockResolvedValue('unused');
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    test('downloads anonymously and keeps the platform credentials for configuration', async () => {
        const creds = { ...credentials };
        const install = jest.spyOn(Utils, 'cacheAndAddPath').mockResolvedValue();
        await Utils.getAndAddCliToPath(creds);
        expect(cache.downloadTool).toHaveBeenCalledTimes(1);
        expect(cache.downloadTool).toHaveBeenCalledWith(url);
        expect(OidcUtils.exchangeOidcToken).not.toHaveBeenCalled();
        expect(creds).toEqual(credentials);
        expect(install).toHaveBeenCalledWith(file, version, sha256);
    });

    test('isolates both cached commands and checks their contents on reuse', async () => {
        const jf = Utils.getJfExecutableName();
        const jfrog = Utils.getJFrogExecutableName();
        const dirs = new Map<string, string>();
        cache.cacheFile.mockImplementation(async (source, target, tool) => {
            const dir = join(root, tool);
            mkdirSync(dir);
            copyFileSync(source, join(dir, target));
            dirs.set(tool, dir);
            return dir;
        });
        cache.find.mockImplementation((tool) => dirs.get(tool) || '');
        await Utils.getAndAddCliToPath({ ...credentials });
        expect(cache.cacheFile).toHaveBeenCalledWith(file, jf, jf + '-' + sha256, version);
        expect(cache.cacheFile).toHaveBeenCalledWith(file, jfrog, jfrog + '-' + sha256, version);
        await Utils.getAndAddCliToPath({ ...credentials });
        expect(cache.downloadTool).toHaveBeenCalledTimes(1);
        expect(core.addPath).toHaveBeenCalledTimes(4);
        const alias = join(root, jfrog + '-' + sha256, jfrog);
        rmSync(alias);
        writeFileSync(alias, 'changed');
        expect(await Utils.loadFromCache(version, sha256)).toBe(false);
        expect(core.addPath).toHaveBeenCalledTimes(4);
    });

    test('rejects unexpected content before cache or PATH changes', async () => {
        writeFileSync(file, '<html>maintenance</html>');
        await expect(Utils.getAndAddCliToPath({ ...credentials })).rejects.toThrow('SHA-256');
        expect(cache.cacheFile).not.toHaveBeenCalled();
        expect(core.addPath).not.toHaveBeenCalled();
    });

    test('does not fall back to the public service if the mirror fails', async () => {
        cache.downloadTool.mockRejectedValue(new Error('offline'));
        await expect(Utils.getAndAddCliToPath({ ...credentials })).rejects.toThrow('offline');
        expect(cache.downloadTool).toHaveBeenCalledTimes(1);
        expect(cache.downloadTool).toHaveBeenCalledWith(url);
    });

    test.each([
        ['download-url', ''],
        ['download-url', 'not a URL'],
        ['download-url', 'http://example.org/jf'],
        ['download-url', 'https://user:pass@example.org/jf'],
        ['download-url', 'https://example.org/jf?token=secret'],
        ['download-url', 'https://example.org/jf#fragment'],
        ['download-sha256', ''],
        ['download-sha256', 'z'.repeat(64)],
        ['download-repository', 'remote'],
        ['version', 'latest'],
    ])('rejects conflicting or invalid input %s = %s before cache lookup', async (name, value) => {
        inputs[name] = value;
        await expect(Utils.getAndAddCliToPath({ ...credentials })).rejects.toThrow('download-');
        expect(cache.find).not.toHaveBeenCalled();
        expect(cache.downloadTool).not.toHaveBeenCalled();
    });
});
