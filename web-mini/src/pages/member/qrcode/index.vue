<script setup lang="ts">
import { getCurrentInstance, nextTick, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import NetworkBanner from '@/components/NetworkBanner.vue';
import { fetchMe, fetchMemberQrTicket } from '@/services/member';
import { friendlyMessage } from '@/utils/errors';
import { boostBrightness, restoreBrightness } from '@/utils/brightness';
import { buildTicketPayload } from '@/utils/memberQr';
import { renderQrOnce } from '@/utils/qrImage';

const QR_SIZE = 280;
const QR_CANVAS_ID = 'qrPage';
const pageInst = getCurrentInstance();
const loading = ref(true);
const errorText = ref('');
const userId = ref(0);
const qrSrc = ref('');
const qrCountdown = ref(0);
let qrTimer: ReturnType<typeof setInterval> | undefined;
let ticketExpiresAt = 0;

function stopCountdown() {
  if (qrTimer) {
    clearInterval(qrTimer);
    qrTimer = undefined;
  }
}

function startCountdown() {
  stopCountdown();
  const tick = () => {
    const left = Math.max(0, Math.round((ticketExpiresAt - Date.now()) / 1000));
    qrCountdown.value = left;
    if (left <= 15) {
      stopCountdown();
      paintQr().catch(() => undefined);
    }
  };
  tick();
  qrTimer = setInterval(tick, 1000);
}

async function paintQr() {
  const { ticket, expiresAt } = await fetchMemberQrTicket();
  ticketExpiresAt = new Date(expiresAt).getTime() || Date.now() + 5 * 60 * 1000;
  await nextTick();
  const src = await renderQrOnce(buildTicketPayload(ticket), {
    size: QR_SIZE,
    component: pageInst?.proxy,
    canvasId: QR_CANVAS_ID,
  });
  if (src) qrSrc.value = src;
  startCountdown();
}

async function paint() {
  loading.value = true;
  errorText.value = '';
  try {
    const me = await fetchMe();
    userId.value = me.id;
    loading.value = false;
    await paintQr();
  } catch (error) {
    errorText.value = friendlyMessage(error, '会员码没有加载出来');
    loading.value = false;
  }
}

onShow(() => {
  boostBrightness();
  paint();
});
onHide(() => { stopCountdown(); restoreBrightness(); });
onUnload(() => { stopCountdown(); restoreBrightness(); });
</script>

<template>
  <view class="page">
    <network-banner />
    <view v-if="loading" class="skel" />
    <view v-else-if="errorText && !qrSrc" class="fail">
      <text>{{ errorText }}</text>
      <button class="retry" hover-class="press" @tap="paint">重试</button>
    </view>
    <view v-else class="card">
      <text class="title">我的会员码</text>
      <image v-if="qrSrc" class="qr-canvas" :src="qrSrc" mode="aspectFit" />
      <view v-else class="qr-canvas qr-canvas--loading" />
      <text v-if="!qrSrc" class="drawing">正在生成…</text>
      <text class="hint">请将此码出示给店员</text>
      <text v-if="qrCountdown > 0" class="drawing">{{ qrCountdown }}s 后失效</text>
      <text class="meta">编号 {{ userId }}</text>
    </view>
    <canvas canvas-id="qrPage" id="qrPage" class="qr-cache" />
  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  padding: 48rpx 40rpx 80rpx;
  box-sizing: border-box;
  background: linear-gradient(160deg, #eafcf8 0%, #e9f3ff 55%, #f3f7f8 100%);
}
.skel {
  height: 640rpx;
  border-radius: 48rpx;
  background: #e2eaee;
}
.card {
  background: #fff;
  border-radius: 48rpx;
  padding: 48rpx 32rpx 56rpx;
  display: flex;
  flex-direction: column;
  align-items: center;
  box-shadow: 0 16rpx 48rpx rgba(10, 60, 58, 0.08);
}
.title {
  font-size: 36rpx;
  font-weight: 800;
  color: #0e1f26;
  margin-bottom: 36rpx;
}
.qr-canvas {
  width: 280px;
  height: 280px;
  background: #fff;
}
.qr-canvas--loading { background: #e2eaee; }
.qr-cache { position: fixed; left: -9999px; top: 0; width: 280px; height: 280px; }
.drawing {
  margin-top: 12rpx;
  color: #8a9aa3;
  font-size: 24rpx;
}
.hint {
  margin-top: 48rpx;
  font-size: 36rpx;
  font-weight: 800;
  color: #009784;
  letter-spacing: 2rpx;
}
.meta {
  margin-top: 20rpx;
  font-size: 24rpx;
  color: #8a9aa3;
}
.fail {
  color: #c22a2e;
  font-weight: 700;
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 24rpx;
}
.retry {
  background: linear-gradient(135deg, #00d6b2, #19a7f8);
  color: #fff;
  border-radius: 999rpx;
}
</style>
