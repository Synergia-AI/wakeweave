// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { diagnosticError } = require('../../core/contracts/diagnostic-error.cjs');

const { currentHeartbeatUsage, heartbeatReadStop } = require('../../core/turn/heartbeat-usage-context');
const { callChatChain, callCrossStationChat } = require('./provider-chat-json.js');
const { callHedgedChat } = require('./provider-chat-hedge.js');
const { streamChat } = require('./provider-chat-stream.js');

// Heartbeat first uses the ordinary configured chain. Only after exhausting
// it does that heartbeat reuse the shared group chain and its recovery state.
class ProviderChatTransport {
  #ports;
  #heartbeatGroupRuns = new WeakMap();

  constructor(ports) {
    this.#ports = ports;
  }

  #primaryRoute() {
    const p = this.#ports;
    return {
      providers: p.providers(), maxAttempts: p.maxAttempts(),
      order: p.order, markActive: p.markActive, log: p.log,
    };
  }

  crossStation({ provider, model }, messages, tools, routing = {}) {
    const p = this.#ports;
    return p.account('chat-cross-station', () =>
      callCrossStationChat({ provider, model }, messages, tools, routing, {
        maxAttempts: p.maxAttempts(), timeoutMs: p.requestTimeout(),
        assertQuota: p.assertQuota, recordQuota: p.recordQuota, log: p.log,
      }));
  }

  json(messages, tools, modelOverride = null, routing = {}) {
    const p = this.#ports;
    return p.account('chat', async () => {
      const crossStation = p.resolve(modelOverride);
      if (crossStation) return this.crossStation(crossStation, messages, tools, routing);
      const heartbeat = currentHeartbeatUsage();
      const onGroupChain = !modelOverride && heartbeat && this.#heartbeatGroupRuns.get(heartbeat);
      if (onGroupChain) return this.#callHeartbeatGroupChain(messages, tools, routing, heartbeat, onGroupChain);
      if (Number(routing.hedgeAfterMs) > 0 && !modelOverride && !heartbeat && !routing.helperQuota) {
        return callHedgedChat(messages, tools, routing, {
          ...this.#primaryRoute(), call: (...args) => this.json(...args),
        });
      }
      return callChatChain(messages, tools, modelOverride, routing, {
        ...this.#primaryRoute(), timeoutMs: p.requestTimeout(),
        assertQuota: p.assertQuota, recordQuota: p.recordQuota,
        onExhausted: error => {
          if (modelOverride || !heartbeat || !p.groupHealth().routes().length) throw error;
          p.log(`[heartbeat] 私聊链整条没走通，退到群聊链：${diagnosticError(error)}`);
          const state = { index: 0, lastError: error };
          this.#heartbeatGroupRuns.set(heartbeat, state);
          return this.#callHeartbeatGroupChain(messages, tools, routing, heartbeat, state);
        },
      });
    });
  }

  async #callHeartbeatGroupChain(messages, tools, routing, heartbeat, state) {
    const p = this.#ports;
    const group = p.groupHealth();
    const routes = group.routes();
    for (; state.index < routes.length; state.index++) {
      const stop = heartbeatReadStop(heartbeat);
      if (stop) throw stop;
      const route = routes[state.index];
      const coolingUntil = group.coolingUntil(route);
      if (coolingUntil) {
        p.log(`[heartbeat] 群聊链 ${route} 还在冷却，跳过（until=${coolingUntil}）`);
        continue;
      }
      try {
        const reply = await this.json(messages, tools, route, routing);
        group.clearFailure(route);
        return reply;
      } catch (error) {
        if (error?.code === 'HEARTBEAT_YIELD' || !error?.providerFailure) throw error;
        group.rememberFailure(route, error);
        state.lastError = error;
      }
    }
    throw state.lastError;
  }

  stream(messages, tools, onContent, modelOverride = null, routing = {}) {
    const p = this.#ports;
    return p.account('chat-stream', async () => {
      // Cross-station group routes return one complete text chunk; the
      // streaming primary transport can emit incremental content.
      const crossStation = p.resolve(modelOverride);
      if (crossStation) {
        const data = await this.crossStation(crossStation, messages, tools, routing);
        const text = String(data?.choices?.[0]?.message?.content || '');
        if (text && typeof onContent === 'function') onContent(text);
        return data;
      }
      return streamChat(messages, tools, onContent, modelOverride, routing, {
        ...this.#primaryRoute(), timeoutMs: p.streamTimeout(), logUsage: p.logUsage,
      });
    });
  }
}

module.exports = { ProviderChatTransport };
