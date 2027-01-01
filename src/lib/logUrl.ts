/** Links sent to clients hold a secret token (pay, sign, booking status). It must not reach the logs. */
export const hideLinkToken = (url: string): string =>
  url.replace(/(\/public\/studio\/(?:invoice|contract|request)\/)[^/?#]+/gi, '$1[hidden]');
