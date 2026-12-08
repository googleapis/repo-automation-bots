// Copyright 2021 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// eslint-disable-next-line node/no-extraneous-import
import {Probot, createProbot, ProbotOctokit} from 'probot';
import {resolve} from 'path';
import nock from 'nock';
import sinon, {SinonStub} from 'sinon';
import {describe, it, beforeEach, afterEach, suite} from 'mocha';
import {handler, DatastorePR} from '../src/merge-on-green';
import {MERGE_ON_GREEN_LABELS} from '../src/labels';
import {logger} from 'gcf-utils';
import assert from 'assert';
// eslint-disable-next-line node/no-extraneous-import
import {Octokit} from '@octokit/rest';
import * as labelUtilsModule from '@google-automations/label-utils';
import * as gcfUtilsModule from 'gcf-utils';

const fetch = require('node-fetch');
const testingOctokitInstance = new Octokit({auth: 'abc123', request: {fetch}});
const sandbox = sinon.createSandbox();

interface PR {
  number: number;
  owner: string;
  repo: string;
  state: string;
  html_url: string;
  repository_url: string;
  user: {
    login: string;
  };
}

nock.disableNetConnect();

const fixturesPath = resolve(__dirname, '../../test/Fixtures');

function getBranchProtection(
  branch: string,
  status: number,
  requiredStatusChecks: string[] = []
) {
  return nock('https://api.github.com')
    .get(`/repos/testOwner/testRepo/branches/${branch}/protection`)
    .reply(
      status,
      status === 404
        ? {message: 'Branch not protected'}
        : {
            required_status_checks: {
              contexts: requiredStatusChecks,
            },
          }
    );
}

function getBranchRules(
  branch: string,
  status: number,
  body: Array<Record<string, unknown>> | Record<string, unknown> = []
) {
  return nock('https://api.github.com')
    .get(`/repos/testOwner/testRepo/rules/branches/${branch}`)
    .reply(status, body);
}

function getPRCleanUp(state: string, merged: boolean) {
  return nock('https://api.github.com')
    .get('/repos/testOwner/testRepo/pulls/1')
    .reply(200, {state, merged});
}

function getLabels(name: string) {
  return nock('https://api.github.com')
    .get('/repos/testOwner/testRepo/issues/1/labels')
    .reply(200, [{name}]);
}

function searchForPRs(pr: PR[], labelName: string) {
  return nock('https://api.github.com')
    .get(
      `/search/issues?q=is%3Aopen%20is%3Apr%20user%3Agoogleapis%20label%3A%22${labelName}%22`
    )
    .reply(200, pr);
}

function removeMogLabel(label: string) {
  return nock('https://api.github.com')
    .delete(`/repos/testOwner/testRepo/issues/1/labels/${label}`)
    .reply(200);
}

function commentOnPR() {
  return nock('https://api.github.com')
    .post('/repos/testOwner/testRepo/issues/1/comments')
    .reply(200);
}

function removeReaction() {
  return nock('https://api.github.com')
    .delete('/repos/testOwner/testRepo/issues/1/reactions/1')
    .reply(204);
}

function getRepoInstallation() {
  return nock('https://api.github.com')
    .get('/repos/testOwner/testRepo/installation')
    .reply(200, {id: 12345});
}
// general structure of tests: this file tests the merge-on-green logic,
// which wraps the merge logic itself. I have attempted to divide up the
// tests based on what its testing, but also based on sandbox scopes for
// mocking the different GCP functions. You'll see suite blocks for the
// different stubs for GCP functions, and describe blocks to describe the
// functionality of what it's actually testing
describe('merge-on-green wrapper logic', () => {
  let probot: Probot;
  let loggerStub: SinonStub;
  let getAuthenticatedOctokitStub: SinonStub;

  beforeEach(() => {
    loggerStub = sandbox.stub(logger, 'error').throwsArg(0);
    getAuthenticatedOctokitStub = sandbox.stub(
      gcfUtilsModule,
      'getAuthenticatedOctokit'
    );
    getAuthenticatedOctokitStub.resolves(new Octokit({request: {fetch}}));
    probot = createProbot({
      overrides: {
        githubToken: 'abc123',
        Octokit: ProbotOctokit.defaults({
          retry: {enabled: false},
          throttle: {enabled: false},
        }),
      },
    });

    probot.load(handler);
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  describe('adding-a-PR-to-Datastore (addPR) method', async () => {
    beforeEach(() => {
      sandbox.replace(handler, 'allowlist', ['testOwner']);
    });

    it('does not add a PR if no classic protection or ruleset checks exist', async () => {
      const scopes = [
        getBranchProtection('main', 404),
        getBranchRules('main', 200, []),
        commentOnPR(),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
    });

    it('does not add a PR if classic protection has empty contexts and ruleset list is empty', async () => {
      const checkSpy = sandbox.spy(handler, 'checkForBranchProtection');
      const scopes = [
        getBranchProtection('main', 200, []),
        getBranchRules('main', 200, []),
        commentOnPR(),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      sinon.assert.notCalled(loggerStub);
      assert.strictEqual(await checkSpy.firstCall.returnValue, undefined);
    });

    it('does not add a PR if classic protection is 404 and ruleset has no required_status_checks', async () => {
      const scopes = [
        getBranchProtection('main', 404),
        getBranchRules('main', 200, [
          {
            type: 'workflows',
            parameters: {
              workflows: [
                {
                  path: '.github/workflows/ci.yml',
                  repository_id: 1,
                },
              ],
            },
          },
          {
            type: 'pull_request',
            parameters: {
              required_approving_review_count: 1,
            },
          },
        ]),
        commentOnPR(),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
    });

    it('adds a PR if classic branch protection only when PR labeled', async () => {
      let branchProtection: string[] | undefined;
      const addPRStub = sandbox.stub(handler, 'addPR').callsFake(async () => {
        branchProtection = await handler.checkForBranchProtection(
          'testOwner',
          'testRepo',
          1,
          'main',
          testingOctokitInstance,
          logger
        );
      });
      const scopes = [
        getBranchProtection('main', 200, ['Special Check']),
        getBranchRules('main', 200, []),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      assert.deepStrictEqual(branchProtection, ['Special Check']);
      addPRStub.restore();
    });

    it('adds a PR if rulesets define required status checks and classic protection is 404', async () => {
      let branchProtection: string[] | undefined;
      const addPRStub = sandbox.stub(handler, 'addPR').callsFake(async () => {
        branchProtection = await handler.checkForBranchProtection(
          'testOwner',
          'testRepo',
          1,
          'main',
          testingOctokitInstance,
          logger
        );
      });
      const scopes = [
        getBranchProtection('main', 404),
        nock('https://api.github.com')
          .get('/repos/testOwner/testRepo/rules/branches/main')
          .reply(
            200,
            [
              {
                type: 'pull_request',
                parameters: {
                  required_approving_review_count: 1,
                },
              },
              {
                type: 'required_status_checks',
                parameters: {
                  required_status_checks: [{context: 'Ruleset Check 1'}],
                },
              },
            ],
            {
              Link: '<https://api.github.com/repos/testOwner/testRepo/rules/branches/main?page=2>; rel="next"',
            }
          ),
        nock('https://api.github.com')
          .get('/repos/testOwner/testRepo/rules/branches/main?page=2')
          .reply(200, [
            {
              type: 'required_status_checks',
              parameters: {
                required_status_checks: [{context: 'Ruleset Check 2'}],
              },
            },
          ]),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      assert.deepStrictEqual(branchProtection, [
        'Ruleset Check 1',
        'Ruleset Check 2',
      ]);
      addPRStub.restore();
    });

    it('deduplicates required status checks from classic protection and rulesets', async () => {
      let branchProtection: string[] | undefined;
      const addPRStub = sandbox.stub(handler, 'addPR').callsFake(async () => {
        branchProtection = await handler.checkForBranchProtection(
          'testOwner',
          'testRepo',
          1,
          'main',
          testingOctokitInstance,
          logger
        );
      });
      const scopes = [
        getBranchProtection('main', 200, ['Shared Check', 'Classic Check']),
        getBranchRules('main', 200, [
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                {context: 'Shared Check'},
                {context: 'Ruleset Check'},
              ],
            },
          },
        ]),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));
      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      assert.deepStrictEqual(branchProtection, [
        'Shared Check',
        'Classic Check',
        'Ruleset Check',
      ]);
      addPRStub.restore();
    });

    //This function is supposed to respond with an error
    it('does not add a PR if branch protection errors and comments on PR when PR labeled', async () => {
      loggerStub.restore();
      const errorSpy = sandbox.spy(logger, 'error');

      const scopes = [getBranchProtection('main', 400, []), commentOnPR()];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));

      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      sinon.assert.calledOnce(errorSpy);
    });

    it('does not add a PR if branch rules error and comments on PR when PR labeled', async () => {
      loggerStub.restore();
      const errorSpy = sandbox.spy(logger, 'error');

      const scopes = [
        getBranchProtection('main', 404),
        getBranchRules('main', 500, {message: 'Internal Server Error'}),
        commentOnPR(),
      ];
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const payload = require(resolve(
        fixturesPath,
        'events',
        'pull_request_labeled'
      ));

      await probot.receive({
        name: 'pull_request',
        payload,
        id: 'abc123',
      });

      scopes.forEach(s => s.done());
      sinon.assert.calledOnce(errorSpy);
    });
  });
  suite('stubbing all GCP functions', () => {
    let addPRStub: SinonStub;
    let removePRStub: SinonStub;
    let getPRStub: SinonStub;

    beforeEach(() => {
      addPRStub = sandbox.stub(handler, 'addPR');
      removePRStub = sandbox.stub(handler, 'removePR');
      getPRStub = sandbox.stub(handler, 'getPR');
    });

    describe('cleaning up PRs', () => {
      beforeEach(() => {
        sandbox.stub(handler, 'getDatastore').resolves([
          [
            {
              repo: 'testRepo',
              number: 1,
              owner: 'testOwner',
              created: Date.now(),
              branchProtection: ['Special Check'],
              label: 'automerge',
              author: 'testOwner',
              reactionId: 1,
              url: 'https://github.com/testOwner/testRepo/pull/1',
              installationId: 1234,
            },
          ],
        ]);
      });
      it('deletes a PR if PR is closed when cleaning up repository', async () => {
        const scopes = [
          getPRCleanUp('closed', false),
          getLabels('automerge'),
          removeMogLabel('automerge'),
          removeReaction(),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.global' as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: {cron_type: 'global', cleanUp: true} as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(removePRStub.called);
      });

      it('deletes a PR if PR is merged when cleaning up repository', async () => {
        const scopes = [
          getPRCleanUp('closed', true),
          getLabels('automerge'),
          removeMogLabel('automerge'),
          removeReaction(),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.global' as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: {cron_type: 'global', cleanUp: true} as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(removePRStub.called);
      });

      it('deletes a PR if label is not found when cleaning up repository', async () => {
        const scopes = [
          getPRCleanUp('closed', true),
          getLabels('anotherLabel'),
          removeMogLabel('automerge'),
          removeReaction(),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.global' as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: {cron_type: 'global', cleanUp: true} as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(removePRStub.called);
      });

      it('does not delete a PR if it is not invalid', async () => {
        const scopes = [getPRCleanUp('open', false), getLabels('automerge')];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.global' as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: {cron_type: 'global', cleanUp: true} as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(!removePRStub.called);
      });
    });
    describe('picking up PRs', () => {
      it('does not add a PR if no labels were found under automerge or automerge exact', async () => {
        const scopes = [
          searchForPRs([], 'automerge'),
          searchForPRs([], 'automerge%3A%20exact'),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            cron_org: 'googleapis',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(!addPRStub.called);
      });

      it('does not run for non-org installations', async () => {
        const stub = sandbox.stub(handler, 'scanForMissingPullRequests');

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        sinon.assert.notCalled(stub);
      });

      it('does not run for non-allowed org installations', async () => {
        const stub = sandbox.stub(handler, 'scanForMissingPullRequests');

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            cron_org: 'external-organization',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        sinon.assert.notCalled(stub);
      });
    });

    describe('PRs when scheduler is called', () => {
      it('maybeReducePRList should return all PRs if there are less than 100 entries in Datastore', () => {
        const pr: DatastorePR = {
          repo: 'testRepo',
          number: 1,
          owner: 'testOwner',
          branchProtection: ['Special Check'],
          label: 'automerge',
          author: 'testOwner',
          reactionId: 1,
          created: '2021-09-28T13:00:36.500Z',
          url: 'http://example.com',
          state: 'continue',
        };
        sandbox.stub(handler, 'getDatastore').resolves([[pr]]);

        assert.deepStrictEqual(handler.maybeReducePRList([pr]), [[pr]]);
      });

      it('maybeReducePRList should return some PRs if there are less than 100 entries in Datastore', () => {
        const prs: DatastorePR[] = [];
        for (let i = 0; i < 100; i++) {
          prs.push({
            repo: 'testRepo',
            number: 1,
            owner: 'testOwner',
            branchProtection: ['Special Check'],
            label: 'automerge',
            author: 'testOwner',
            reactionId: 1,
            created: 'created',
            url: 'http://example.com',
            state: 'continue',
          });
        }
        sandbox.stub(handler, 'getDatastore').resolves([prs]);

        const [reducedPRs] = handler.maybeReducePRList(prs);

        assert.ok(reducedPRs.length <= 25);
      });
    });

    describe('PRs when labeled', () => {
      beforeEach(() => {
        sandbox.replace(handler, 'allowlist', ['testOwner']);
      });
      // handler.allowlist = ['testOwner'];
      it('adds a PR when label is added correctly', async () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const payload = require(resolve(
          fixturesPath,
          'events',
          'pull_request_labeled'
        ));

        await probot.receive({
          name: 'pull_request',
          payload,
          id: 'abc123',
        });

        assert(addPRStub.called);
      });

      it('does not add a PR if PR is labeled but does not include MOG', async () => {
        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'labeled',
            number: 1,
            repository: {
              name: 'testRepo',
              owner: {
                login: 'testOwner',
              },
            },
            pull_request: {
              html_url: 'https://github.com/testOwner/testRepo/pull/6',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'bug',
                },
              ],
            },
            installation: {
              id: 'abc123',
            },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(!addPRStub.called);

        logger.info('stub called? ' + addPRStub.called);
      });

      it('does not delete a PR from datastore if it unlabeled another label other than MOG', async () => {
        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'unlabeled',
            repository: {
              name: 'testRepo',
              owner: {
                login: 'testOwner',
              },
            },
            pull_request: {
              number: 1,
              html_url: 'https://github.com/testOwner/testRepo/pull/6',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'automerge',
                },
              ],
            },
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(!getPRStub.called);
        assert(!removePRStub.called);

        logger.info('getPR stub called? ' + getPRStub.called);
        logger.info('remove stub called? ' + removePRStub.called);
      });

      it('does not add a PR if PR is labeled but is not in allowlist', async () => {
        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'labeled',
            number: 1,
            repository: {
              name: 'testRepo',
              owner: {
                login: 'denylistOwner',
              },
            },
            pull_request: {
              html_url: 'https://github.com/testOwner/testRepo/pull/6',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'automerge',
                },
              ],
            },
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(!addPRStub.called);

        logger.info('stub called? ' + addPRStub.called);
      });
    });
  });

  suite(
    'PRs when closed, merged or unlabeled, testing getPR method (no stub)',
    () => {
      let addPRStub: SinonStub;
      let removePRStub: SinonStub;

      beforeEach(() => {
        addPRStub = sandbox.stub(handler, 'addPR');
        removePRStub = sandbox.stub(handler, 'removePR');
      });

      it('deletes a PR from datastore if it was closed', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves({
          number: 1,
          repo: 'testRepo',
          owner: 'testOwner',
          state: 'continue',
          branchProtextion: ['Special Check'],
          label: 'automerge',
          author: 'testOwner',
          url: 'https://github.com/testOwner/testRepo/pull/6',
          reactionId: 1,
        });

        const scopes = [removeReaction(), removeMogLabel('automerge')];

        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'closed',
            repository: {
              name: 'testRepo',
              owner: {
                login: 'testOwner',
              },
            },
            pull_request: {
              number: 1,
              html_url: 'https://github.com/testOwner/testRepo/pull/6',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'automerge',
                },
              ],
            },
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(getPRStub.called);
        scopes.forEach(s => s.done());
        assert(removePRStub.called);

        logger.info('getPR stub called? ' + getPRStub.called);
        logger.info('remove stub called? ' + removePRStub.called);

        getPRStub.restore();
      });

      it('deletes a PR from datastore if it unlabeled MOG', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves({
          number: 1,
          repo: 'testRepo',
          owner: 'testOwner',
          state: 'continue',
          branchProtextion: ['Special Check'],
          label: 'automerge',
          author: 'testOwner',
          url: 'https://github.com/testOwner/testRepo/pull/6',
          reactionId: 1,
        });

        const scopes = [removeReaction(), removeMogLabel('automerge')];

        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'unlabeled',
            repository: {
              name: 'testRepo',
              owner: {
                login: 'testOwner',
              },
            },
            pull_request: {
              number: 1,
              html_url: 'https://github.com/testOwner/testRepo/pull/6',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'buggy',
                },
              ],
            },
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(getPRStub.called);
        scopes.forEach(s => s.done());
        assert(removePRStub.called);

        logger.info('getPR stub called? ' + getPRStub.called);
        logger.info('remove stub called? ' + removePRStub.called);
        getPRStub.restore();
      });

      it('does not delete a PR if PR merged is not in the table', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves(undefined);

        await probot.receive({
          name: 'pull_request',
          payload: {
            action: 'closed',
            merged: 'true',
            repository: {
              name: 'notherightrepo',
              owner: {
                login: 'nottherightowner',
              },
            },
            pull_request: {
              number: 1,
              html_url: 'https://github.com/testOwner/testRepo/pull/8',
              user: {
                login: 'testOwner',
              },
              labels: [
                {
                  name: 'automerge',
                },
              ],
            },
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        assert(getPRStub.called);
        assert(!removePRStub.called);

        logger.info('getPR stub called? ' + getPRStub.called);
        logger.info('remove stub called? ' + removePRStub.called);
        getPRStub.restore();
      });

      it('adds a PR if the PR was not picked up by a webhook event w automerge label', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves();
        const scopes = [
          searchForPRs(
            [
              {
                number: 1,
                owner: 'testOwner',
                repo: 'testRepo',
                state: 'continue',
                repository_url:
                  'https://api.github.com/repos/testOwner/testRepo',
                html_url: 'https://github.com/testOwner/testRepo/pull/1',
                user: {
                  login: 'testOwner',
                },
              },
            ],
            'automerge'
          ),
          searchForPRs([], 'automerge%3A%20exact'),
          getRepoInstallation(),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            cron_org: 'googleapis',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(getPRStub.called);
        assert(addPRStub.called);
        getPRStub.restore();
      });

      it('adds a PR if the PR was not picked up by a webhook event w automerge: exact label', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves();
        const scopes = [
          searchForPRs([], 'automerge'),
          searchForPRs(
            [
              {
                number: 1,
                owner: 'testOwner',
                repo: 'testRepo',
                state: 'continue',
                repository_url:
                  'https://api.github.com/repos/testOwner/testRepo',
                html_url: 'https://github.com/testOwner/testRepo/pull/6',
                user: {
                  login: 'testOwner',
                },
              },
            ],
            'automerge%3A%20exact'
          ),
          getRepoInstallation(),
        ];

        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            cron_org: 'googleapis',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });

        scopes.forEach(s => s.done());
        assert(getPRStub.called);
        assert(addPRStub.called);
        getPRStub.restore();
      });

      it('does not add a PR if label is in Datastore already', async () => {
        const getPRStub = sandbox.stub(handler, 'getPR').resolves({
          number: 1,
          repo: 'testRepo',
          owner: 'testOwner',
          state: 'continue',
          branchProtextion: ['Special Check'],
          label: 'automerge',
          author: 'testOwner',
          url: 'https://github.com/testOwner/testRepo/pull/6',
          reactionId: 1,
        });

        const scopes = [
          searchForPRs(
            [
              {
                number: 1,
                owner: 'testOwner',
                repo: 'testRepo',
                state: 'continue',
                repository_url:
                  'https://api.github.com/repos/testOwner/testRepo',
                html_url: 'https://github.com/testOwner/testRepo/pull/6',
                user: {
                  login: 'testOwner',
                },
              },
            ],
            'automerge'
          ),
          searchForPRs([], 'automerge%3A%20exact'),
        ];
        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.installation' as any,
          payload: {
            cron_type: 'installation',
            cron_org: 'googleapis',
            findHangingPRs: true,
            installation: {id: 1234},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
          id: 'abc123',
        });
        scopes.forEach(s => s.done());
        assert(getPRStub.called);
        assert(!addPRStub.called);
        getPRStub.restore();
      });

      it('syncs its own labels', async () => {
        const sandbox = sinon.createSandbox();
        const syncLabelsStub = sandbox.stub(labelUtilsModule, 'syncLabels');
        const payload = {
          repository: {
            name: 'Hello-World',
            full_name: 'Codertocat/Hello-World',
            owner: {
              login: 'Codertocat',
            },
          },
          organization: {
            login: 'Codertocat',
          },
          cron_org: 'Codertocat',
          syncLabels: true,
          installation: {id: 1234},
        };
        await probot.receive({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          name: 'schedule.repository' as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payload: payload as any,
          id: 'abc123',
        });
        sinon.assert.calledOnceWithExactly(
          syncLabelsStub,
          sinon.match.instanceOf(Octokit),
          'Codertocat',
          'Hello-World',
          sinon.match.array.deepEquals(MERGE_ON_GREEN_LABELS)
        );
        sandbox.restore();
      });
    }
  );
});
