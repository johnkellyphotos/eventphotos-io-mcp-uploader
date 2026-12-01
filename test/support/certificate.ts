import { generate } from 'selfsigned';

export interface TestCertificate {
    key: string;
    cert: string;
}

export const LOCALHOST = 'localhost';
const certificates = new Map<string, Promise<TestCertificate>>();

/**
 * A self-signed certificate made once per test process and never written to disk: for localhost and 127.0.0.1, or
 * for another host name only.
 */
export function testCertificate(host: string = LOCALHOST): Promise<TestCertificate> {
    const altNames = host === LOCALHOST ? [{ type: 2 as const, value: LOCALHOST }, { type: 7 as const, ip: '127.0.0.1' }] : [{ type: 2 as const, value: host }];
    const certificate = certificates.get(host) ?? generate([{ name: 'commonName', value: host }], {
        keyType: 'ec',
        curve: 'P-256',
        algorithm: 'sha256',
        notAfterDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
        extensions: [
            { name: 'basicConstraints', cA: true },
            { name: 'subjectAltName', altNames },
        ],
    }).then((pems) => ({ key: pems.private, cert: pems.cert }));
    certificates.set(host, certificate);
    return certificate;
}
