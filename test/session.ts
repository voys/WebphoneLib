import test from 'ava';
import { EventEmitter } from 'events';
import * as sinon from 'sinon';

import { Referrer } from 'sip.js/lib/api/referrer';
import { SessionState } from 'sip.js/lib/api/session-state';

import { ClientImpl } from '../src/client';
import { SessionStatus } from '../src/enums';
import * as Features from '../src/features';
import { SessionImpl } from '../src/session';
import { ReconnectableTransport } from '../src/transport';

import { createClientImpl, defaultUAFactory } from './_helpers';

const holdModifier = async description => description;

/**
 * An answered call on top of a fake SIP.js session. `answer` decides how the server responds to
 * a re-INVITE: a status code, or an error when SIP.js refuses to send it.
 */
function createCall(answer: () => number | Error) {
  const stateListeners = [];
  const handlers = [];
  const offers = [];

  const sipSession: any = Object.assign(new EventEmitter(), {
    request: { callId: 'call-1', headers: {} },
    remoteIdentity: { uri: { user: '123' } },
    state: SessionState.Established,
    stateChange: { on: listener => stateListeners.push(listener) },
    bye: sinon.spy(async () => {
      sipSession.state = SessionState.Terminated;
      stateListeners.forEach(listener => listener(SessionState.Terminated));
    }),
    invite: async ({ requestDelegate, sessionDescriptionHandlerModifiers }) => {
      const result = answer();
      if (result instanceof Error) {
        throw result;
      }

      offers.push(sessionDescriptionHandlerModifiers.includes(holdModifier) ? 'hold' : 'active');
      const response = { message: { statusCode: result } };
      if (result === 200) {
        requestDelegate.onAccept(response);
      } else {
        requestDelegate.onReject(response);
      }
    },
    setupSessionDescriptionHandler: () => {
      sipSession._sessionDescriptionHandler = { holdModifier, close: sinon.spy() };
      handlers.push(sipSession._sessionDescriptionHandler);
    }
  });
  Object.defineProperty(sipSession, 'sessionDescriptionHandler', {
    get: () => sipSession._sessionDescriptionHandler
  });
  sipSession.setupSessionDescriptionHandler();

  const session: SessionImpl = new (SessionImpl as any)({
    session: sipSession,
    media: { input: {}, output: {} },
    onTerminated: () => undefined,
    isIncoming: true
  });
  // The audio nodes of a call do not exist outside a browser.
  (session.media as any).stopInput = () => undefined;
  (session.media as any).stopOutput = () => undefined;

  return { session, sipSession, handlers, offers };
}

test.serial('ends the call when the server does not know it anymore on hold', async t => {
  const { session, sipSession } = createCall(() => 481);

  await t.throwsAsync(
    () => session.hold().catch(({ rejectCode }) => Promise.reject(new Error(rejectCode))),
    {
      message: '481'
    }
  );

  t.is(await session.terminated(), 'dialog_lost');
  t.is(session.status, SessionStatus.TERMINATED);
  t.true(sipSession.bye.calledOnce);
});

test.serial('keeps the call when a re-INVITE is rejected for another reason', async t => {
  const { session, sipSession } = createCall(() => 491);

  await t.throwsAsync(
    () => session.hold().catch(({ rejectCode }) => Promise.reject(new Error(rejectCode))),
    {
      message: '491'
    }
  );

  t.false(sipSession.bye.called);
  t.false(session.holdState);
});

test.serial('ends the call when the server does not know it anymore on transfer', async t => {
  const { session } = createCall(() => 200);
  sinon.stub(Referrer.prototype, 'refer').callsFake(async ({ requestDelegate }) => {
    requestDelegate.onReject({ message: { statusCode: 481 } } as any);
    return undefined;
  });

  t.false(await session.blindTransfer('sip:200@voipgrid.nl'));

  t.is(await session.terminated(), 'dialog_lost');
});

test.serial('rejects when SIP.js refuses to send a re-INVITE', async t => {
  const { session } = createCall(() => new Error('Reinvite in progress.'));

  await t.throwsAsync(() => session.hold(), { message: 'Reinvite in progress.' });
});

test.serial('stays on hold when a held call is revived', async t => {
  const { session, offers } = createCall(() => 200);
  await session.hold();

  await session.revive();

  t.deepEqual(offers, ['hold', 'hold']);
  t.is(session.status, SessionStatus.ON_HOLD);
  t.true(session.holdState);

  await session.unhold();

  t.deepEqual(offers, ['hold', 'hold', 'active']);
  t.is(session.status, SessionStatus.ACTIVE);
});

test.serial('closes the connection from before the reconnect when the call ends', async t => {
  const { session, handlers } = createCall(() => 200);

  await session.revive();
  t.false(handlers[0].close.called);

  await session.bye();
  await session.terminated();

  t.true(handlers[0].close.calledOnce);
});

test.serial('a call that cannot be revived does not stop the other calls', async t => {
  sinon.stub(Features, 'checkRequired').returns(true);
  let transport: ReconnectableTransport;
  const client: ClientImpl = createClientImpl(defaultUAFactory(), (uaFactory, options) => {
    transport = new ReconnectableTransport(uaFactory, options);
    return transport;
  });
  const lost = createCall(() => 481);
  const kept = createCall(() => 200);
  (client as any).sessions = { lost: lost.session, kept: kept.session };

  transport.emit('reviveSessions');

  t.is(await lost.session.terminated(), 'dialog_lost');
  t.deepEqual(kept.offers, ['active']);
  t.is(kept.session.status, SessionStatus.ACTIVE);
});
