import {lookup} from 'node:dns/promises';
import {BlockList, isIP} from 'node:net';

// The bot runs on a home server, so a pasted link must not reach the router,
// other machines, or services that only listen locally.
const privateAddresses = new BlockList();
for (const range of '0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4 ::/127 fc00::/7 fe80::/10 ff00::/8'.split(' ')) {
  const [network, prefix] = range.split('/');
  privateAddresses.addSubnet(network, Number(prefix), network.includes(':') ? 'ipv6' : 'ipv4');
}

const isPrivateAddress = (address: string) => privateAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

/** Rejects links to private or local network addresses. Unknown hosts pass; opening them fails on its own. */
export const assertPublicUrl = async (url: URL): Promise<void> => {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : await lookup(host, {all: true}).then(found => found.map(({address}) => address), () => []);
  if (addresses.some(isPrivateAddress)) {
    throw new Error('I can\'t play links from a private network');
  }
};
