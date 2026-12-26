// What the npm packages have in common. The SDKs and the command line tool are published together with one version.
export const VERSION = '1.1.3';
/** @nexa-cloud/rules and @nexa-cloud/emulator: previews with a version and a release (release-preview.yml) of their own. */
export const PREVIEW_VERSION = '0.1.0';
export const PREVIEWS = ['rules', 'emulator'];

/** The public repository the packages are built from, such as https://github.com/<account>/<name>. npm compares it letter by letter. */
export const repository = () => {
  const url = String(process.env.NEXA_NPM_REPOSITORY || (process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : ''));
  if (url && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url)) throw new Error('NEXA_NPM_REPOSITORY must be like https://github.com/account/name');
  return url;
};

export function npmFields(name, directory) {
  const url = repository();
  return {
    name: `@nexa-cloud/${name}`, version: PREVIEWS.includes(name) ? PREVIEW_VERSION : VERSION, type: 'module', license: 'Apache-2.0',
    homepage: 'https://nexaid.nexasoft.co.in/docs',
    ...(url ? { repository: { type: 'git', url: `git+${url}.git`, directory }, bugs: { url: `${url}/issues` } } : {}),
    keywords: ['nexa', 'authentication', 'database', 'hosting'],
    publishConfig: { access: 'public', provenance: true },
  };
}
