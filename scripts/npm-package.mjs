// What the npm packages have in common. All are published together with one version.
export const VERSION = '1.1.2';

/** The public repository the packages are built from, such as https://github.com/<account>/<name>. npm compares it letter by letter. */
export const repository = () => {
  const url = String(process.env.NEXA_NPM_REPOSITORY || (process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : ''));
  if (url && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url)) throw new Error('NEXA_NPM_REPOSITORY must be like https://github.com/account/name');
  return url;
};

export function npmFields(name, directory) {
  const url = repository();
  return {
    name: `@nexa-cloud/${name}`, version: VERSION, type: 'module', license: 'Apache-2.0',
    homepage: 'https://nexaid.nexasoft.co.in/docs',
    ...(url ? { repository: { type: 'git', url: `git+${url}.git`, directory }, bugs: { url: `${url}/issues` } } : {}),
    keywords: ['nexa', 'authentication', 'database', 'hosting'],
    publishConfig: { access: 'public', provenance: true },
  };
}
