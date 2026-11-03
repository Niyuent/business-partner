<script setup lang="ts">
import { computed, getCurrentInstance, nextTick, ref, watch } from 'vue';
import { useSessionStore } from '@/stores/session';
import { fetchMemberAlliances, type AllianceGroup } from '@/services/galaxy';
import {
  fetchMe,
  fetchMemberQrTicket,
  fetchPointAccount,
  type AlliancePointAccount,
} from '@/services/member';
import { friendlyMessage } from '@/utils/errors';
import { useDeskStore } from '@/stores/desk';
import { useMallStore } from '@/stores/mall';
import { useWalletStore } from '@/stores/wallet';
import { enableShareMenu, rememberMember } from '@/utils/share';
import { boostBrightness, restoreBrightness } from '@/utils/brightness';
import { buildTicketPayload } from '@/utils/memberQr';
import { renderQrOnce } from '@/utils/qrImage';

const QR_SIZE = 220;
const QR_CANVAS_ID = 'qrHome';
/** 票据失效前 15 秒自动重签，避免店员扫到刚过期的码。 */
const QR_REFRESH_LEAD = 15;
/** 切回本面板 30 秒内的重复激活不重新拉全量数据。 */
const SILENT_WINDOW_MS = 30_000;
/** 新手引导只在用户真正「零资产」时出现，关掉后不再打扰。 */
const GUIDE_KEY = 'mini_guide_dismissed';

const props = defineProps<{ active?: boolean }>();
const session = useSessionStore();
const pageInst = getCurrentInstance();
const loading = ref(true);
const errorText = ref('');
const nickname = ref('');
const balance = ref(0);
const pointAccounts = ref<AlliancePointAccount[]>([]);
const unusedCoupons = ref(0);
/** null = 已用券数据还没就绪（不能当成 0，否则会误判新用户） */
const usedCoupons = ref<number | null>(null);
const userId = ref(0);
const memberAvatar = ref('');
const qrSrc = ref('');
const qrCountdown = ref(0);
const alliances = ref<AllianceGroup[]>([]);
const allianceHint = ref('');
const totalEarned = ref(0);
const guideDismissed = ref(!!uni.getStorageSync(GUIDE_KEY));

/** 成长标签：用真实累计获得积分分级，不承诺任何权益，只做身份感。 */
const levelText = computed(() => {
  const earned = totalEarned.value;
  if (earned >= 2000) return '老友';
  if (earned >= 500) return '熟客';
  if (earned >= 1) return '常客';
  return '新会员';
});

/** 三个数字都为「确定的 0」才算新用户；任一未就绪就不弹引导，避免误伤老用户。 */
const isNewbie = computed(
  () =>
    !loading.value &&
    balance.value === 0 &&
    unusedCoupons.value === 0 &&
    usedCoupons.value === 0,
);

function dismissGuide() {
  guideDismissed.value = true;
  uni.setStorageSync(GUIDE_KEY, 1);
}

let qrTimer: ReturnType<typeof setInterval> | undefined;
let ticketExpiresAt = 0;
let lastLoadedAt = 0;

async function load(silent = false) {
  if (!silent) loading.value = true;
  errorText.value = '';
  try {
    const [me, account] = await Promise.all([
      fetchMe(),
      fetchPointAccount(),
    ]);
    rememberMember(me.id);
    nickname.value = me.nickname || session.profileName || '会员';
    memberAvatar.value = me.avatar || '';
    userId.value = me.id;
    pointAccounts.value = account.accounts?.length
      ? account.accounts
      : [
          {
            accountId: 0,
            allianceId: account.account.allianceId || 1,
            allianceName: account.account.allianceName || '积分',
            balance: account.account.balance,
            totalEarned: 0,
            totalSpent: 0,
            available: account.summary?.available ?? account.account.balance,
            mainPoints: account.account.mainPoints ?? account.summary?.mainPoints ?? 0,
            subPoints: account.account.subPoints ?? account.summary?.subPoints ?? 0,
          },
        ];
    balance.value =
      account.summary?.totalBalance ??
      pointAccounts.value.reduce((s, a) => s + a.balance, 0) ??
      account.summary?.available ??
      account.account.balance;
    totalEarned.value = pointAccounts.value.reduce((sum, item) => sum + (item.totalEarned || 0), 0);
    await Promise.all([
      useWalletStore().warm('UNUSED'),
      useWalletStore().warm('USED'),
    ]).catch(() => undefined);
    const unusedSnap = useWalletStore().snapshot('UNUSED');
    const usedSnap = useWalletStore().snapshot('USED');
    unusedCoupons.value = unusedSnap.total || 0;
    // ready=false 说明这一路没拉成功，宁可显示「—」也不能冒充 0
    usedCoupons.value = usedSnap.ready ? usedSnap.total : null;
    useMallStore().warm().catch(() => undefined);
    loadAlliancesPreview();
    lastLoadedAt = Date.now();
    loading.value = false;
    await nextTick();
    await loadQr();
  } catch (error) {
    errorText.value = friendlyMessage(error, '会员码没有加载出来');
    loading.value = false;
  } finally {
    uni.stopPullDownRefresh();
  }
}

async function loadAlliancesPreview() {
  try {
    const data = await fetchMemberAlliances();
    alliances.value = (data.alliances || []).slice(0, 3);
    const totalShops = (data.alliances || []).reduce((sum, a) => sum + a.merchantCount, 0);
    allianceHint.value = data.total
      ? `${data.total} 个联盟 · ${totalShops} 家店`
      : '暂无联盟';
  } catch {
    alliances.value = [];
    allianceHint.value = '点开查看联盟商家';
  }
}

async function loadQr() {
  const { ticket, expiresAt } = await fetchMemberQrTicket();
  ticketExpiresAt = new Date(expiresAt).getTime() || Date.now() + 5 * 60 * 1000;
  const src = await renderQrOnce(buildTicketPayload(ticket), {
    size: QR_SIZE,
    component: pageInst?.proxy,
    canvasId: QR_CANVAS_ID,
  });
  if (src) qrSrc.value = src;
  startCountdown();
}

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
    if (left <= QR_REFRESH_LEAD) {
      stopCountdown();
      // 静默重签：失败时保留旧码，下次激活或手动刷新再试
      loadQr().catch(() => undefined);
    }
  };
  tick();
  qrTimer = setInterval(tick, 1000);
}

function refreshQr() {
  loadQr().catch((error) => {
    errorText.value = friendlyMessage(error, '会员码刷新失败，请稍后重试');
  });
}

function goPoints() {
  uni.navigateTo({ url: '/pages/member/points/index' });
}

function showPointsHelp() {
  uni.showModal({
    title: '积分说明',
    content: '通用积分可在所有店换券，专属积分仅限在主体店换券。',
    showCancel: false,
    confirmText: '知道了',
  });
}

function goMall() {
  useMallStore().warm().catch(() => undefined);
  useDeskStore().member = 'mall';
}

function goAlliance() {
  uni.navigateTo({ url: '/pages/member/galaxy/index' });
}

const desk = useDeskStore();
watch(() => desk.pull, () => { if (props.active) load(true); });

watch(
  () => props.active,
  (on) => {
    if (!on) {
      stopCountdown();
      restoreBrightness();
      return;
    }
    session.hydrate();
    enableShareMenu();
    boostBrightness();
    if (Date.now() - lastLoadedAt < SILENT_WINDOW_MS) {
      // 刚加载过：只补一次二维码，不重复拉全量
      if (!qrSrc.value) loadQr().catch(() => undefined);
      return;
    }
    load();
  },
  { immediate: true },
);
</script>

<template>
  <view class="page">
    <view class="hero">
      <view class="hero__row">
        <text class="hero__title">我的会员码</text>
        <view class="hero__help" @tap="goPoints">权益</view>
      </view>
    </view>

    <view v-if="loading" class="skel" />
    <view v-else-if="errorText && !qrSrc" class="fail">
      <text>{{ errorText }}</text>
      <button class="retry" hover-class="press" @tap="load()">重试</button>
    </view>
    <view v-else class="mem">
      <view class="user-row">
        <image
          v-if="memberAvatar || session.avatar"
          class="avatar avatar--img"
          :src="memberAvatar || session.avatar"
          mode="aspectFill"
        />
        <view v-else class="avatar">{{ nickname.slice(0, 1) }}</view>
        <text class="nm">{{ nickname }}</text>
        <view class="lv">{{ levelText }}</view>
      </view>
      <view class="qr-wrap">
        <image v-if="qrSrc" class="qr-canvas" :src="qrSrc" mode="aspectFit" />
        <view v-else class="qr-canvas qr-canvas--loading" />
        <view class="logo">Z</view>
      </view>
      <view class="qr-tip">
        向店员出示，扫码即得积分
        <text class="refresh" @tap="refreshQr">刷新</text>
        <text v-if="qrCountdown > 0" class="qr-ttl">{{ qrCountdown }}s 后失效</text>
      </view>
      <text class="code-num">编号 {{ userId }}</text>
      <swiper
        v-if="pointAccounts.length"
        class="pts-swiper"
        :indicator-dots="pointAccounts.length > 1"
        indicator-color="rgba(0,0,0,.12)"
        indicator-active-color="#00b8a0"
        :circular="pointAccounts.length > 1"
        previous-margin="24rpx"
        next-margin="24rpx"
      >
        <swiper-item v-for="item in pointAccounts" :key="item.allianceId">
          <view class="pts-card">
            <view class="pts-card__hd">
              <text class="pts-card__name">{{ item.allianceName }}</text>
              <view class="pts-card__help" @tap.stop="showPointsHelp">?</view>
            </view>
            <text class="pts-card__n">{{ item.available ?? item.balance }}</text>
            <text class="pts-card__l">可用积分</text>
            <text class="pts-card__split">
              含通用积分 {{ item.mainPoints ?? item.main_points ?? 0 }}，专属积分 {{ item.subPoints ?? item.sub_points ?? 0 }}
            </text>
          </view>
        </swiper-item>
      </swiper>
      <view class="pts-row">
        <view class="p">
          <view class="v">{{ unusedCoupons }}</view>
          <view class="l">待用券</view>
        </view>
        <view class="div" />
        <view class="p">
          <view class="v">{{ balance }}</view>
          <view class="l">积分合计</view>
        </view>
        <view class="div" />
        <view class="p">
          <view class="v">{{ usedCoupons ?? '—' }}</view>
          <view class="l">已用券</view>
        </view>
      </view>
      <view class="acts">
        <button class="btn-ghost" hover-class="press" @tap="goPoints">积分明细</button>
        <button class="btn-primary" hover-class="press" @tap="goMall">去兑换</button>
      </view>
    </view>

    <view v-if="isNewbie && !guideDismissed" class="card guide">
      <view class="guide__hd">
        <text class="guide__t">三步玩转商盟</text>
        <text class="guide__x" @tap="dismissGuide">关闭</text>
      </view>
      <view class="guide__step">
        <text class="guide__i">1</text>
        <view class="guide__body">
          <text class="guide__n">到联盟商家消费</text>
          <text class="guide__d">结账时出示上面这张会员码，店员扫一下就登记好了</text>
        </view>
      </view>
      <view class="guide__step">
        <text class="guide__i">2</text>
        <view class="guide__body">
          <text class="guide__n">自动攒积分</text>
          <text class="guide__d">消费金额直接折算积分，不用额外操作</text>
        </view>
      </view>
      <view class="guide__step">
        <text class="guide__i">3</text>
        <view class="guide__body">
          <text class="guide__n">积分换代金券</text>
          <text class="guide__d">在积分商城换券，下次到店直接抵钱</text>
        </view>
      </view>
      <button class="guide__btn" hover-class="press" @tap="dismissGuide">知道了，开始用</button>
    </view>

    <view class="card alliance" hover-class="press" @tap="goAlliance">
      <view class="card__head row">
        <text>周围商家联盟</text>
        <text class="more">{{ allianceHint || '查看' }} ›</text>
      </view>
      <view v-if="alliances.length" class="alliance-list">
        <view v-for="item in alliances" :key="item.id" class="alliance-row">
          <view class="alliance-ico">盟</view>
          <view class="alliance-main">
            <text class="alliance-name">{{ item.name }}</text>
            <text class="alliance-shops">
              {{ item.merchants.map((m) => m.name).slice(0, 4).join('、') }}
              <text v-if="item.merchantCount > 4"> 等 {{ item.merchantCount }} 家</text>
              <text v-else> · {{ item.merchantCount }} 家</text>
            </text>
          </view>
        </view>
      </view>
      <view v-else class="alliance-empty">看看附近联盟里有哪些店可以积分消费</view>
    </view>

    <canvas canvas-id="qrHome" id="qrHome" class="qr-cache" />
  </view>
</template>

<style scoped>
.page { min-height: 100vh; padding-bottom: 220rpx; box-sizing: border-box; background: #f3f7f8; }
.hero {
  padding: 24rpx 32rpx 80rpx;
  background: linear-gradient(135deg, #00c9a7 0%, #2e90ff 100%);
  border-radius: 0 0 48rpx 48rpx;
}
.hero__row { display: flex; align-items: center; justify-content: space-between; }
.hero__title { color: #fff; font-size: 34rpx; font-weight: 800; }
.hero__help {
  padding: 10rpx 22rpx; border-radius: 999rpx;
  background: rgba(255,255,255,.18); color: #fff; font-size: 24rpx; border: 1px solid rgba(255,255,255,.3);
}
.mem {
  margin: -48rpx 32rpx 24rpx; background: #fff; border-radius: 48rpx; padding: 32rpx 28rpx 36rpx;
  box-shadow: 0 16rpx 48rpx rgba(10, 60, 58, 0.08); display: flex; flex-direction: column; align-items: center;
}
.user-row { width: 100%; display: flex; align-items: center; gap: 16rpx; margin-bottom: 24rpx; }
.avatar {
  width: 72rpx; height: 72rpx; border-radius: 24rpx;
  background: linear-gradient(135deg, #00d6b2, #19a7f8); color: #fff;
  display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 30rpx;
}
.nm { flex: 1; font-size: 30rpx; font-weight: 800; color: #0e1f26; }
.lv {
  padding: 6rpx 16rpx; border-radius: 999rpx; background: #fff5e5; color: #b26b00;
  font-size: 22rpx; font-weight: 700;
}
.qr-wrap { position: relative; padding: 16rpx; background: #f3f7f8; border-radius: 28rpx; }
.qr-canvas { width: 220px; height: 220px; background: #fff; border-radius: 12rpx; }
.qr-canvas--loading { background: #e2eaee; }
.qr-cache { position: fixed; left: -9999px; top: 0; width: 220px; height: 220px; }
.logo {
  position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
  width: 56rpx; height: 56rpx; border-radius: 16rpx;
  background: linear-gradient(135deg, #00d6b2, #19a7f8); color: #fff;
  font-weight: 800; font-size: 28rpx;
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 8rpx 20rpx rgba(0,184,160,.35);
}
.qr-tip { margin-top: 20rpx; color: #6d818b; font-size: 24rpx; display: flex; gap: 12rpx; align-items: center; }
.refresh { color: #009784; font-weight: 700; }
.qr-ttl { color: #b26b00; font-size: 22rpx; }
.code-num { margin-top: 8rpx; color: #b3c0c7; font-size: 22rpx; letter-spacing: 2rpx; }
.pts-swiper { width: 100%; height: 248rpx; margin-top: 24rpx; }
.pts-card {
  margin: 0 8rpx; height: 224rpx; border-radius: 28rpx; padding: 24rpx 28rpx;
  background: linear-gradient(135deg, #0f766e 0%, #0e7490 55%, #1d4ed8 100%);
  color: #fff; box-sizing: border-box; display: flex; flex-direction: column; justify-content: center;
}
.pts-card__hd { display: flex; align-items: center; justify-content: space-between; gap: 12rpx; }
.pts-card__name { font-size: 24rpx; opacity: 0.85; font-weight: 600; }
.pts-card__help {
  width: 36rpx; height: 36rpx; border-radius: 999rpx;
  border: 1px solid rgba(255,255,255,.55); color: #fff;
  font-size: 22rpx; font-weight: 800; line-height: 36rpx; text-align: center;
  opacity: 0.95; flex-shrink: 0;
}
.pts-card__n { margin-top: 6rpx; font-size: 52rpx; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1.1; }
.pts-card__l { margin-top: 4rpx; font-size: 22rpx; opacity: 0.75; }
.pts-card__split { margin-top: 10rpx; font-size: 22rpx; opacity: 0.88; line-height: 1.35; }
.pts-row {
  width: 100%; margin-top: 16rpx; display: flex; align-items: center;
  padding: 20rpx 0; border-top: 1px solid #eaf0f2;
}
.p { flex: 1; text-align: center; }
.v { font-size: 36rpx; font-weight: 800; color: #0e1f26; font-variant-numeric: tabular-nums; }
.l { margin-top: 6rpx; color: #8a9aa3; font-size: 22rpx; }
.div { width: 1px; height: 48rpx; background: #eaf0f2; }
.acts { width: 100%; display: flex; gap: 16rpx; margin-top: 24rpx; }
.btn-ghost, .btn-primary {
  flex: 1; height: 84rpx; line-height: 84rpx; border-radius: 999rpx; font-size: 28rpx; font-weight: 700; margin: 0;
}
.btn-ghost { background: #f1f5f7; color: #33454f; }
.btn-primary {
  background: linear-gradient(135deg, #00d6b2, #19a7f8); color: #fff;
  box-shadow: 0 16rpx 40rpx rgba(0,184,160,.28);
}
.card {
  margin: 0 32rpx 20rpx; background: #fff; border-radius: 48rpx; padding: 28rpx;
  box-shadow: 0 16rpx 48rpx rgba(10, 60, 58, 0.08);
}
.card__head { font-size: 28rpx; font-weight: 700; color: #0e1f26; }
.card__head.row { display: flex; align-items: center; justify-content: space-between; }
.more { font-size: 22rpx; color: #009784; font-weight: 700; }
.alliance-list { margin-top: 16rpx; }
.alliance-row {
  display: flex; align-items: center; gap: 16rpx;
  padding: 16rpx 0; border-top: 1px solid #eaf0f2;
}
.alliance-row:first-child { border-top: none; }
.alliance-ico {
  width: 64rpx; height: 64rpx; border-radius: 20rpx; background: #e8fbf7; color: #00766a;
  display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 24rpx; flex-shrink: 0;
}
.alliance-main { flex: 1; min-width: 0; }
.alliance-name { display: block; font-size: 28rpx; font-weight: 700; color: #0e1f26; }
.alliance-shops {
  display: block; margin-top: 6rpx; font-size: 22rpx; color: #8a9aa3;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.alliance-empty { margin-top: 16rpx; color: #8a9aa3; font-size: 24rpx; line-height: 1.5; }
.avatar--img { padding: 0; }
.guide__hd { display: flex; align-items: center; justify-content: space-between; }
.guide__t { font-size: 30rpx; font-weight: 800; color: #0e1f26; }
.guide__x { color: #8a9aa3; font-size: 24rpx; padding: 4rpx 8rpx; }
.guide__step { display: flex; align-items: flex-start; gap: 16rpx; margin-top: 20rpx; }
.guide__i {
  width: 44rpx; height: 44rpx; border-radius: 999rpx; flex-shrink: 0;
  background: #e8fbf7; color: #00766a; font-size: 24rpx; font-weight: 800;
  display: flex; align-items: center; justify-content: center;
}
.guide__body { flex: 1; min-width: 0; }
.guide__n { display: block; font-size: 26rpx; font-weight: 700; color: #0e1f26; }
.guide__d { display: block; margin-top: 4rpx; font-size: 22rpx; color: #8a9aa3; line-height: 1.45; }
.guide__btn {
  margin-top: 24rpx; height: 76rpx; line-height: 76rpx; border-radius: 999rpx;
  background: linear-gradient(135deg, #00d6b2, #19a7f8); color: #fff;
  font-size: 26rpx; font-weight: 700; margin-bottom: 0;
}
.skel { margin: -48rpx 32rpx 24rpx; height: 720rpx; border-radius: 48rpx; background: #e2eaee; }
.fail {
  margin: -48rpx 32rpx 24rpx; padding: 48rpx; background: #fff; border-radius: 48rpx;
  color: #c22a2e; font-weight: 700; display: flex; flex-direction: column; gap: 24rpx;
}
.retry { background: #00b8a0; color: #fff; border-radius: 999rpx; }
</style>
