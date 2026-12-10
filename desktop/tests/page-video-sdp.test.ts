// Pins the camera-answer SDP filter: hostnames, loopback/link-local/metadata addresses and smuggled lines never reach the app's peer connection, while ordinary LAN answers pass untouched.
import { describe, it, expect } from 'vitest';
import { filterAnswerSdp, filterCandidate } from '../src/main/pages/page-video-sdp';

const cand = (addr: string) => `candidate:1 1 udp 2130706431 ${addr} 5000 typ host`;
const lines = (s: string) => s.split('\r\n');

describe('filterAnswerSdp', () => {
  it('keeps LAN/public candidates and counts them', () => {
    const sdp = ['v=0', `a=${cand('192.168.1.20')}`, `a=${cand('8.8.8.8')}`, `a=${cand('2606:4700::1111')}`].join('\r\n');
    const r = filterAnswerSdp(sdp);
    expect(r.usable).toBe(3);
    expect(r.sdp).toBe(sdp);
  });

  it('drops hostname, loopback, link-local, metadata, and unspecified candidates', () => {
    const sdp = [
      `a=${cand('camera.local')}`, `a=${cand('127.0.0.1')}`, `a=${cand('169.254.169.254')}`,
      `a=${cand('::1')}`, `a=${cand('fe80::1')}`, `a=${cand('0.0.0.0')}`, `a=${cand('fd00:ec2::254')}`,
    ].join('\r\n');
    expect(filterAnswerSdp(sdp)).toEqual({ sdp: '', usable: 0 });
  });

  it('drops malformed candidates (too few fields, no typ word) and remote-candidates', () => {
    const sdp = ['a=candidate:1 1 udp 1 10.0.0.1 5000', 'a=candidate:1 1 udp 1 10.0.0.1 5000 xxx host', 'a=remote-candidates:1 127.0.0.1 5000', 'a=sendrecv'].join('\r\n');
    expect(filterAnswerSdp(sdp)).toEqual({ sdp: 'a=sendrecv', usable: 0 });
  });

  it('splits on bare CR so a smuggled second line is judged on its own', () => {
    const r = filterAnswerSdp(`a=sendrecv\ra=${cand('127.0.0.1')}\ra=${cand('10.0.0.5')}`);
    expect(lines(r.sdp)).toEqual(['a=sendrecv', `a=${cand('10.0.0.5')}`]);
    expect(r.usable).toBe(1);
  });

  it('normalises line endings to CRLF', () => {
    expect(filterAnswerSdp('v=0\ns=-\n').sdp).toBe('v=0\r\ns=-\r\n');
  });

  it('keeps allowed c= lines and the no-address forms', () => {
    for (const c of ['c=IN IP4 192.168.1.5', 'c=IN IP4 0.0.0.0', 'c=IN IP6 ::', 'c=IN IP6 2606:4700::1111']) {
      expect(filterAnswerSdp(c).sdp).toBe(c);
    }
  });

  it('rewrites bad c= lines to the no-address form (keeping family)', () => {
    expect(filterAnswerSdp('c=IN IP4 127.0.0.1').sdp).toBe('c=IN IP4 0.0.0.0');
    expect(filterAnswerSdp('c=IN IP4 evil.example').sdp).toBe('c=IN IP4 0.0.0.0');
    expect(filterAnswerSdp('c=IN  IP4 127.0.0.1').sdp).toBe('c=IN IP4 0.0.0.0');
    expect(filterAnswerSdp('c=IN IP6 ::1').sdp).toBe('c=IN IP6 ::');
    expect(filterAnswerSdp('c=in ip6 fe80::1').sdp).toBe('c=IN IP6 ::');
    expect(filterAnswerSdp('c=garbage').sdp).toBe('c=IN IP4 0.0.0.0');
  });

  it('filters a=rtcp lines: bare port ok, allowed address ok, bad/unparsable dropped', () => {
    expect(filterAnswerSdp('a=rtcp:9000').sdp).toBe('a=rtcp:9000');
    expect(filterAnswerSdp('a=rtcp:9000 IN IP4 192.168.1.5').sdp).toBe('a=rtcp:9000 IN IP4 192.168.1.5');
    expect(filterAnswerSdp('a=rtcp:9000 IN IP4 127.0.0.1').sdp).toBe('');
    expect(filterAnswerSdp('a=rtcp:9000 IN IP4 host.local').sdp).toBe('');
    expect(filterAnswerSdp('a=rtcp:abc').sdp).toBe('');
  });

  it('passes unrelated lines untouched and handles empty input', () => {
    expect(filterAnswerSdp('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96').sdp).toBe('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96');
    expect(filterAnswerSdp('')).toEqual({ sdp: '', usable: 0 });
  });
});

describe('filterCandidate', () => {
  it('accepts a string or an init object and returns normalised JSON', () => {
    expect(JSON.parse(filterCandidate(cand('192.168.1.9'))!)).toEqual({ candidate: cand('192.168.1.9') });
    const out = JSON.parse(filterCandidate({ candidate: cand('192.168.1.9'), sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u', extra: 'x' })!);
    expect(out).toEqual({ candidate: cand('192.168.1.9'), sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u' });
  });

  it('accepts an a= prefix and collapses whitespace', () => {
    const out = JSON.parse(filterCandidate('a=candidate:1   1 udp 1  10.0.0.1 5000 typ host')!);
    expect(out.candidate).toBe('candidate:1 1 udp 1 10.0.0.1 5000 typ host');
  });

  it('returns null for non-objects, missing/empty/overlong candidates', () => {
    for (const v of [null, undefined, 5, {}, { candidate: 3 }, '', { candidate: '' }, 'candidate:' + 'x'.repeat(1100)]) {
      expect(filterCandidate(v)).toBeNull();
    }
  });

  it('returns null for hostnames, never-dial addresses and control characters', () => {
    expect(filterCandidate(cand('cam.local'))).toBeNull();
    expect(filterCandidate(cand('127.0.0.1'))).toBeNull();
    expect(filterCandidate(cand('169.254.169.254'))).toBeNull();
    expect(filterCandidate(`${cand('10.0.0.1')}\r\na=${cand('127.0.0.1')}`)).toBeNull();
    expect(filterCandidate(`${cand('10.0.0.1')}\0`)).toBeNull();
  });

  it('drops out-of-range or wrongly typed optional fields', () => {
    const base = { candidate: cand('10.0.0.1') };
    expect(JSON.parse(filterCandidate({ ...base, sdpMid: 'm'.repeat(65), sdpMLineIndex: 16, usernameFragment: 7 })!)).toEqual(base);
    expect(JSON.parse(filterCandidate({ ...base, sdpMLineIndex: 1.5 })!)).toEqual(base);
    expect(JSON.parse(filterCandidate({ ...base, sdpMLineIndex: -1 })!)).toEqual(base);
    expect(JSON.parse(filterCandidate({ ...base, sdpMLineIndex: 15 })!).sdpMLineIndex).toBe(15);
  });
});
