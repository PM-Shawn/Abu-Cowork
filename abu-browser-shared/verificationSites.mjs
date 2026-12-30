const services = [
  ['google.com', '/recaptcha/'], ['recaptcha.net', '/recaptcha/'], ['gstatic.com', '/recaptcha/'],
  ['hcaptcha.com', '/'], ['challenges.cloudflare.com', '/'],
  ['geetest.com', '/'], ['geevisit.com', '/'], ['captcha.qq.com', '/'], ['captcha.qcloud.com', '/'],
  ['captcha.gtimg.com', '/'], ['o.alicdn.com', '/captcha-frontend/'], ['g.alicdn.com', '/AWSC/'],
  ['g.alicdn.com', '/sd/nc/'], ['captcha.aliyuncs.com', '/'],
];

export function isVerificationUrl(value) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.replace(/\.$/u, '');
  return services.some(([domain, path]) =>
    (host === domain || host.endsWith('.' + domain)) && url.pathname.startsWith(path));
}
