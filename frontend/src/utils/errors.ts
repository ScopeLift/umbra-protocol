// Error messages that aren't worth showing to the user or reporting
const messagesToIgnore = [
  'walletSelect must be called before walletCheck', // user decided not to connect wallet
  'Navigating to current location', // e.g. user clicks "Home" in nav bar when already on home page
  "Cannot read property 'validate' of null", // user navigates off Send page too quickly after sending, so "resetValidation()" fails
  'Document is not focused', // happens when user unfocuses DOM while app was trying to copy something to clipboard
  'unknown account #0', // happens when we try to connect to a locked wallet
];
const ignoredMessagePattern = new RegExp(messagesToIgnore.join('|'));

/**
 * @notice Returns true if the message contains one of the error messages that aren't worth showing to the user or
 * reporting
 * @param message Message to check
 */
export function isIgnoredMessage(message: string): boolean {
  return ignoredMessagePattern.test(message);
}

/**
 * @notice Returns true if the value is a non-null object, so its properties can be read
 * @param value Value to check
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * @notice Converts a thrown value or promise rejection reason to an Error
 * @dev Error instances are returned unchanged. Wallets and JSON-RPC providers often throw plain objects such as
 * `{ code, message }`, so their message is kept. Any other value becomes an Error with an empty message.
 * @param value Value that was thrown, or the reason a promise was rejected
 */
export function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === 'string') return new Error(value);
  if (isRecord(value) && typeof value.message === 'string') return new Error(value.message);
  return new Error();
}

// ethers v5 adds details to the end of its error messages, such as "(action=..., transaction={...}, code=...,
// version=...)", preceded for some codes by a link to its docs, such as "[ See: https://links.ethers.org/... ]"
const ethersMessageDetails = / (\[ See: |\().*code=[A-Z_]+, version=[^)]*\)$/s;

/**
 * @notice Returns a short message for a thrown value or promise rejection reason, suitable for showing to the user
 * @dev ethers v5 errors keep their short message, or the revert reason when there is one, in `reason`, while `message`
 * adds details that can include whole transactions. When `reason` is empty, the details are removed from `message`.
 * @param value Value that was thrown, or the reason a promise was rejected
 */
export function getErrorMessage(value: unknown): string {
  if (isRecord(value) && typeof value.reason === 'string' && value.reason) return value.reason;
  return toError(value).message.replace(ethersMessageDetails, '');
}

// The EIP-1193 code for a rejected request, followed by the WalletConnect SDK's codes for a user rejecting a request,
// chains, methods, and events
const userRejectionCodes = [4001, 5000, 5001, 5002, 5003];

// Wallets word rejections in different ways, such as "User rejected the request.", "user reject this request", "User
// denied transaction signature.", "User canceled", and "User disapproved requested methods"
const userRejectionMessage = /user (reject|denied|cancell?ed|disapproved)/i;

function isUserRejectionCode(code: unknown): boolean {
  return typeof code === 'number' && userRejectionCodes.includes(code);
}

/**
 * @notice Returns true if the value is the error from a user rejecting a request in their wallet, such as a
 * transaction or a signature request
 * @dev ethers v5 converts a rejection to an `ACTION_REJECTED` error only when the wallet's message contains "user
 * denied". Other wallets reject with the EIP-1193 code 4001 or a WalletConnect rejection code, which ethers passes
 * through unchanged, sometimes nested in the error's `error` property. Some wallets use generic JSON-RPC codes such as
 * -32603 and -32000, which unrelated errors share, so the message is checked as a fallback.
 * @param value Value that was thrown, or the reason a promise was rejected
 */
export function isUserRejection(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.code === 'ACTION_REJECTED' || isUserRejectionCode(value.code)) return true;
  if (isRecord(value.error) && isUserRejectionCode(value.error.code)) return true;
  return typeof value.message === 'string' && userRejectionMessage.test(value.message);
}
