import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, getAddress, http, isAddress, keccak256, parseUnits, zeroAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { polygon } from 'viem/chains';
import { fail } from './desk.js';

const derive = promisify(scrypt);
const N = 131072, r = 8, p = 1, dklen = 32;
const scryptOptions = { N, r, p, maxmem: 192 * 1024 * 1024 };
// https://docs.polymarket.com/resources/contracts
const pusd = '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB';
const strip = hex => hex.slice(2);
const mac = (key, data) => Buffer.from(strip(keccak256(Buffer.concat([key.subarray(16, 32), data]))), 'hex');

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw fail('Wallet password must be 12–256 characters.');
  }
}

function keyAccount(key) {
  if (typeof key !== 'string' || !/^0x[\da-f]{64}$/i.test(key)) throw fail('Enter a 0x-prefixed 32-byte private key.');
  try { return privateKeyToAccount(key); } catch { throw fail('This is not a valid Polygon private key.'); }
}

export async function encryptKey(key, password) {
  validatePassword(password);
  const address = keyAccount(key).address;
  const salt = randomBytes(32), iv = randomBytes(16);
  const derived = await derive(password, salt, dklen, scryptOptions);
  const plain = Buffer.from(strip(key), 'hex');
  try {
    const cipher = createCipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { version: 3, id: randomUUID(), address: strip(address).toLowerCase(), crypto: {
      cipher: 'aes-128-ctr', cipherparams: { iv: iv.toString('hex') }, ciphertext: ciphertext.toString('hex'),
      kdf: 'scrypt', kdfparams: { n: N, r, p, dklen, salt: salt.toString('hex') }, mac: mac(derived, ciphertext).toString('hex'),
    } };
  } finally { derived.fill(0); plain.fill(0); }
}

export async function decryptKey(store, password) {
  validatePassword(password);
  const c = store?.crypto;
  const k = c?.kdfparams;
  if (store?.version !== 3 || c?.cipher !== 'aes-128-ctr' || c?.kdf !== 'scrypt'
      || k?.n !== N || k?.r !== r || k?.p !== p || k?.dklen !== dklen
      || !/^[0-9a-f]{32}$/i.test(c?.cipherparams?.iv) || !/^[0-9a-f]{64}$/i.test(k?.salt)
      || !/^[0-9a-f]{64}$/i.test(c?.ciphertext) || !/^[0-9a-f]{64}$/i.test(c?.mac)) throw fail('Invalid local keystore.');
  const derived = await derive(password, Buffer.from(k.salt, 'hex'), dklen, scryptOptions);
  try {
    const ciphertext = Buffer.from(c.ciphertext, 'hex');
    if (!timingSafeEqual(mac(derived, ciphertext), Buffer.from(c.mac, 'hex'))) throw fail('Incorrect wallet password.', 403);
    const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), Buffer.from(c.cipherparams.iv, 'hex'));
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      const key = `0x${plain.toString('hex')}`;
      if (strip(keyAccount(key).address).toLowerCase() !== store.address) throw fail('Keystore address does not match.');
      return key;
    } finally { plain.fill(0); }
  } finally { derived.fill(0); }
}

export function validateTransfer({ recipient, asset, amount }, ownAddress) {
  if (typeof recipient !== 'string' || !isAddress(recipient)) throw fail('Enter a valid 0x Polygon address.');
  const to = getAddress(recipient);
  if (to === zeroAddress || to === ownAddress) throw fail('The recipient cannot be the zero address or this wallet.');
  if (asset !== 'POL' && asset !== 'pUSD') throw fail('Choose POL or pUSD.');
  const decimals = asset === 'POL' ? 18 : 6;
  if (typeof amount !== 'string' || amount.length > 40 || !new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`).test(amount)) {
    throw fail(`Enter a positive amount with up to ${decimals} decimal places.`);
  }
  const units = parseUnits(amount, decimals);
  if (units <= 0n) throw fail('Enter a positive amount.');
  return { to, asset, amount: formatUnits(units, decimals), units };
}

export function localWallet(file, rpc) {
  let key;
  let preview;
  const rpcConfig = { chain: polygon, transport: http(rpc, { timeout: 8000 }) };
  const publicClient = createPublicClient(rpcConfig);
  const read = () => readFile(file, 'utf8').then(JSON.parse);
  const account = () => { if (!key) throw fail('Unlock your local wallet first.', 403); return keyAccount(key); };
  function unlockedKey() { account(); return key; }
  return {
    async state() {
      try { const store = await read(); return { address: getAddress(`0x${store.address}`), unlocked: !!key }; }
      catch (e) { if (e.code !== 'ENOENT') throw e; return { address: null, unlocked: false }; }
    },
    async create(password, imported) {
      const generated = imported ?? generatePrivateKey();
      const store = await encryptKey(generated, password);
      try { await writeFile(file, JSON.stringify(store, null, 2), { flag: 'wx', mode: 0o600 }); }
      catch (e) { if (e.code === 'EEXIST') throw fail('A local keystore already exists.', 409); throw e; }
      return getAddress(`0x${store.address}`);
    },
    async unlock(password) { key = await decryptKey(await read(), password); return account().address; },
    lock() { key = undefined; preview = undefined; },
    unlockedKey,
    async exportKey(password) { return decryptKey(await read(), password); },
    async balances(address) {
      if (await publicClient.getChainId() !== 137) throw fail('The configured RPC is not Polygon.', 502);
      const [pol, usd] = await Promise.all([
        publicClient.getBalance({ address }),
        publicClient.readContract({ address: pusd, abi: erc20Abi, functionName: 'balanceOf', args: [address] }),
      ]);
      return { POL: formatUnits(pol, 18), pUSD: formatUnits(usd, 6) };
    },
    prepare(input) {
      const transfer = validateTransfer(input, account().address);
      preview = { ...transfer, id: randomUUID(), until: Date.now() + 60000 };
      return { id: preview.id, recipient: transfer.to, amount: transfer.amount, asset: transfer.asset };
    },
    async send(id, password) {
      const tx = preview;
      preview = undefined;
      if (!tx || tx.id !== id || tx.until < Date.now()) throw fail('Transfer confirmation expired. Preview it again.');
      const signer = account();
      await decryptKey(await read(), password);
      if (account().address !== signer.address) throw fail('Wallet session changed.');
      if (await publicClient.getChainId() !== 137) throw fail('The configured RPC is not Polygon.', 502);
      const client = createWalletClient({ ...rpcConfig, account: signer });
      if (tx.asset === 'POL') return client.sendTransaction({ to: tx.to, value: tx.units });
      const { request } = await publicClient.simulateContract({ account: signer, address: pusd, abi: erc20Abi,
        functionName: 'transfer', args: [tx.to, tx.units] });
      return client.writeContract(request);
    },
  };
}
