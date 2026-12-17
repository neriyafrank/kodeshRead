/**
 * Facts shown by the "אודות" screen (pure JS, shared by src/app/about.tsx and scripts/selftest.js).
 *
 * The cloud library is built from Otzaria's repositories (LIBRARY_SOURCE_REPOS: Otzaria/otzaria-library + the Sefaria
 * books of Otzaria/SefariaExport) with the Otzaria team's approval; the folders listed in config/excluded_folders.txt
 * are left out at the request of their owners (.github/workflows/build-library.yml, scripts/ci/library-sources.js).
 * Keep LIBRARY_SOURCE_REPOS equal to the workflow's SOURCE_REPOS (self-tested).
 */
'use strict';

const LIBRARY_SOURCE_REPOS = ['Otzaria/otzaria-library', 'Otzaria/SefariaExport'];

/** Display name of the app: must equal app.json `expo.name` (self-tested). */
const APP_NAME = 'קרן זוית';

const ABOUT = {
  appName: APP_NAME,
  sourceRepos: LIBRARY_SOURCE_REPOS,
  /** Credit link on the About screen: the Otzaria project's site. */
  otzariaUrl: 'https://www.otzaria.org',
  /** Public copy of docs/privacy.html (GitHub Pages). Must be the same address as Play Console > App content > Privacy policy. */
  privacyUrl: 'https://neriyafrank.github.io/kodeshRead/privacy.html',
};

module.exports = { ABOUT };
