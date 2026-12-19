/**
 * The provider transport: `requestUrl` dressed as the slice of `fetch` the AI
 * clients use — statuses resolve, bodies read through json()/text(), and a
 * cancel or timeout rejects at once even though `requestUrl` takes no signal.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { requestUrl } from 'obsidian';
import { httpRequest } from '../../../src/services/http';

const requestUrlMock = requestUrl as unknown as jest.Mock<(param: object) => Promise<unknown>>;

function reply(status: number, text: string, json?: () => unknown) {
    return {
        status,
        text,
        headers: {},
        get json(): unknown {
            return json ? json() : JSON.parse(text);
        },
    };
}

beforeEach(() => {
    requestUrlMock.mockReset();
});

describe('httpRequest', () => {
    it('passes method, headers and body through, and never lets requestUrl throw on a status', async () => {
        requestUrlMock.mockResolvedValue(reply(200, '{"ok":1}'));

        await httpRequest('https://api.example.com/x', {
            method: 'POST',
            headers: { Authorization: 'Bearer k' },
            body: '{}',
        });

        expect(requestUrlMock).toHaveBeenCalledWith({
            url: 'https://api.example.com/x',
            method: 'POST',
            headers: { Authorization: 'Bearer k' },
            body: '{}',
            throw: false,
        });
    });

    it('resolves a non-2xx status with ok false, its body still readable', async () => {
        requestUrlMock.mockResolvedValue(reply(429, '{"error":"slow down"}'));

        const response = await httpRequest('https://api.example.com/x');

        expect(response.ok).toBe(false);
        expect(response.status).toBe(429);
        await expect(response.json()).resolves.toEqual({ error: 'slow down' });
        await expect(response.text()).resolves.toBe('{"error":"slow down"}');
    });

    it('rejects json() for a body that is not JSON, like fetch', async () => {
        requestUrlMock.mockResolvedValue(reply(200, '<html>'));

        const response = await httpRequest('https://api.example.com/x');

        await expect(response.json()).rejects.toThrow();
    });

    it('sends nothing when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(httpRequest('https://api.example.com/x', { signal: controller.signal })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(requestUrlMock).not.toHaveBeenCalled();
    });

    it('rejects at once when the signal aborts mid-request, with the signal’s reason', async () => {
        requestUrlMock.mockReturnValue(new Promise(() => undefined));
        const controller = new AbortController();

        const pending = httpRequest('https://api.example.com/x', { signal: controller.signal });
        const reason = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        controller.abort(reason);

        await expect(pending).rejects.toBe(reason);
    });

    it('passes a transport failure through as an Error', async () => {
        requestUrlMock.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
        const controller = new AbortController();

        await expect(httpRequest('https://api.example.com/x', { signal: controller.signal })).rejects.toThrow(
            'net::ERR_INTERNET_DISCONNECTED',
        );
    });
});
