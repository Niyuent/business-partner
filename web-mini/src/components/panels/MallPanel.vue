<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSessionStore } from '@/stores/session';
import {
  exchangeCoupon,
  fetchExchangeOptions,
  fetchMe,
  fetchPointAccount,
  type AlliancePointAccount,
  type ExchangeOptions,
} from '@/services/member';
import { useMallStore, type MallRow } from '@/stores/mall';
import { useWalletStore } from '@/stores/wallet';
import { friendlyMessage } from '@/utils/errors';
import { HttpError } from '@/utils/request';
import { rememberMember } from '@/utils/share';
import { useDeskStore } from '@/stores/desk';
import { grantSubscribe } from '@/utils/subscribe';
import { fetchMemberAlliances } from '@/services/galaxy';
import SuccessBurst from '@/components/SuccessBurst.vue';

const props = defineProps<{ active?: boolean }>();
const session = useSessionStore();
const mall = useMallStore();
const desk = useDeskStore();

/** 列表行 = 商城行 + 这张券「用什么分能兑 / 我够不够」 */
type PanelRow = MallRow & {
  affordable: boolean;
  payWith?: 'MAIN' | 'BOTH';
  payWithText?: string;
  limitReached?: boolean;
};

const list = ref<PanelRow[]>([]);
const total = ref(0);
const page = ref(1);
const loading = ref(false);
const loadingMore = ref(false);
const errorText = ref('');
const userId = ref(0);
const balance = ref(0);
const accounts = ref<AlliancePointAccount[]>([]);
const allianceId = ref(0);
/** 全部联盟（含没有积分账户的），用于商城切换：每个联盟都有自己的券池 */
const allianceTabs = ref<{ id: number; name: string }[]>([]);
const exchanging = ref(false);
const burst = ref(false);
/** 可兑清单：哪几家店发的分能兑哪张券（后端权威口径） */
const options = ref<ExchangeOptions | null>(null);
let afterBurst: (() => void) | null = null;
/** 用户手动选过的联盟：面板重新激活时不再被默认联盟覆盖 */
let pickedAllianceId = 0;
/** 切换序号：只应用最后一次切换的结果，避免旧联盟响应覆盖新联盟 */
let switchSeq = 0;

const showSkeleton = computed(() => loading.value && !list.value.length);
/** 严格按当前联盟取账户：没有积分账户的联盟就是 0 分，不能回退到别的联盟 */
const currentAccount = computed(() =>
  accounts.value.find((a) => a.allianceId === allianceId.value),
);
const currentBalance = computed(() => {
  const acc = currentAccount.value;
  if (!acc) return 0;
  return acc.spendable ?? acc.available ?? acc.balance ?? 0;
});
const currentAllianceName = computed(
  () => allianceTabs.value.find((a) => a.id === allianceId.value)?.name || '全部联盟',
);
/**
 * 桥店积分：可兑额度里不属于本联盟账户、但由「同时加入本联盟的商家」发的那部分。
 * 这些分按产品规则可以在本联盟花，但扣分记在发分时的联盟账户上，
 * 所以必须与「本联盟账户余额」分开显示，用户才不会对不上账。
 */
const bridgePoints = computed(() =>
  Math.max(0, currentBalance.value - (currentAccount.value?.balance ?? 0)),
);
/** 当前积分真正换得起的件数，比写「共 N 件」有用：一眼知道能换几个。 */
const affordableCount = computed(() =>
  options.value
    ? options.value.affordableCount
    : list.value.filter((item) => currentBalance.value >= item.cost).length,
);

/** 兑换按钮文案：说清是「分不够」还是「这类分不够」还是「已兑过」 */
function btnText(item: PanelRow) {
  if (item.affordable) return '一键兑换';
  if (item.limitReached) return '已达限领';
  if (item.payWith === 'MAIN' && options.value && options.value.pool.mainPoints < item.cost) {
    return '需主体积分';
  }
  return '积分不足';
}

function hydrate() {
  // 缓存属于别的联盟时绝不渲染，否则切换后会出现「两个联盟商品一样」
  if (mall.ready && mall.allianceId && mall.allianceId !== allianceId.value) {
    list.value = [];
    total.value = 0;
    return false;
  }
  const optMap = new Map((options.value?.items ?? []).map((i) => [i.templateId, i]));
  list.value = mall.rows.map((row) => {
    const opt = optMap.get(row.id);
    return {
      ...row,
      // 有权威清单就按它判；没拉到（接口降级）才退回旧的「余额够就亮」
      affordable: opt ? opt.affordable : currentBalance.value >= row.cost,
      payWith: opt?.payWith,
      payWithText: opt?.payWithText,
      limitReached: opt?.limitReached,
    };
  });
  total.value = mall.total;
  page.value = mall.page;
  return mall.ready;
}

function pickDefaultAlliance(acc: Awaited<ReturnType<typeof fetchPointAccount>>) {
  const listAcc = acc.accounts?.length ? acc.accounts : [];
  accounts.value = listAcc;
  // 用户手动切过的联盟优先，面板重新激活时保持住
  if (pickedAllianceId && allianceTabs.value.some((a) => a.id === pickedAllianceId)) {
    return pickedAllianceId;
  }
  const last = acc.lastEarnAllianceId;
  if (last && listAcc.some((a) => a.allianceId === last)) return last;
  const withBal = listAcc.find((a) => (a.spendable ?? a.available ?? a.balance) > 0);
  return withBal?.allianceId || listAcc[0]?.allianceId || allianceTabs.value[0]?.id || 1;
}

async function load(reset: boolean, force = false) {
  errorText.value = '';
  if (reset) {
    const had = hydrate();
    loading.value = !had && list.value.length === 0;
  } else {
    if (list.value.length >= 50) return;
    loadingMore.value = true;
  }
  try {
    if (reset) {
      const seq = switchSeq;
      const [me, account, alliances] = await Promise.all([
        fetchMe().catch(() => null),
        fetchPointAccount().catch(() => null),
        fetchMemberAlliances().catch(() => null),
      ]);
      // 列出全部联盟：没有积分账户的联盟也要能进商城浏览
      if (alliances?.alliances?.length) {
        allianceTabs.value = alliances.alliances.map((a) => ({ id: a.id, name: a.name }));
      }
      if (me) {
        userId.value = me.id;
        rememberMember(me.id);
      }
      if (account) {
        balance.value = account.summary?.totalBalance ?? account.summary?.available ?? account.account.balance;
        allianceId.value = pickDefaultAlliance(account);
      }
      const aid = allianceId.value || allianceTabs.value[0]?.id || 1;
      // 可兑清单与商品列表并行拉：清单失败不影响页面，只是退回「余额够就亮」
      const [opts] = await Promise.all([
        fetchExchangeOptions({ allianceId: aid }).catch(() => null),
        mall.warm(force, aid),
      ]);
      // 期间用户切了联盟，这次结果已过期，别把旧联盟内容盖回来
      if (seq !== switchSeq) return;
      options.value = opts;
      if (!props.active) return;
      hydrate();
    } else {
      const next = page.value + 1;
      await mall.loadPage(next, { append: true, allianceId: allianceId.value || 1 });
      if (!props.active) return;
      hydrate();
    }
  } catch (error) {
    if (!list.value.length) errorText.value = friendlyMessage(error, '券列表没有加载出来');
  } finally {
    loading.value = false;
    loadingMore.value = false;
    uni.stopPullDownRefresh();
  }
}

async function switchAlliance(id: number) {
  if (id === allianceId.value) return;
  const seq = ++switchSeq;
  pickedAllianceId = id;
  allianceId.value = id;
  // 立刻清空旧联盟商品，避免请求期间看起来「两个联盟商品一样」
  list.value = [];
  total.value = 0;
  page.value = 1;
  options.value = null;
  loading.value = true;
  errorText.value = '';
  try {
    const [opts] = await Promise.all([
      fetchExchangeOptions({ allianceId: id }).catch(() => null),
      mall.warm(true, id),
    ]);
    if (seq !== switchSeq) return;
    options.value = opts;
    if (!props.active) return;
    hydrate();
  } catch (error) {
    if (seq === switchSeq) errorText.value = friendlyMessage(error, '券列表没有加载出来');
  } finally {
    if (seq === switchSeq) loading.value = false;
  }
}

function more() {
  if (loading.value || loadingMore.value || list.value.length >= total.value) return;
  load(false);
}

function goPoints() {
  uni.navigateTo({ url: '/pages/member/points/index' });
}

/**
 * 兑换后一律以服务端为准重拉余额 / 可兑清单 / 券池。
 * 桥店规则下扣分可能落在「发分时的那个联盟」账户，前端按当前联盟做减法必错，
 * 而且库存、限领、已售罄状态也都只有服务端知道。
 */
async function refreshAfterExchange() {
  const aid = allianceId.value || 1;
  const seq = switchSeq;
  const [account, opts] = await Promise.all([
    fetchPointAccount().catch(() => null),
    fetchExchangeOptions({ allianceId: aid }).catch(() => null),
    mall.warm(true, aid).catch(() => undefined),
  ]);
  if (seq !== switchSeq) return;
  if (account) {
    accounts.value = account.accounts ?? [];
    balance.value = account.summary?.totalBalance ?? account.summary?.available ?? account.account.balance;
  }
  options.value = opts;
  if (props.active) hydrate();
}

function ask(item: PanelRow) {
  if (exchanging.value) return;
  if (!userId.value) {
    uni.showToast({ title: '正在同步会员信息，请稍后再试', icon: 'none' });
    return;
  }
  if (!item.affordable) {
    const title = item.limitReached
      ? '这张券你已经兑过了'
      : btnText(item) === '需主体积分'
        ? '这张券要用主体商家发的积分'
        : '积分不够哦';
    uni.showToast({ title, icon: 'none' });
    return;
  }
  const tip = item.payWith === 'MAIN' ? '\n（仅可用主体积分）' : '';
  uni.showModal({
    title: '确认兑换',
    content: `确认消耗 ${item.cost} 积分兑换此券吗？${tip}`,
    success: async (res) => {
      if (!res.confirm || exchanging.value) return;
      exchanging.value = true;
      try {
        await exchangeCoupon({
          userId: userId.value,
          allianceId: allianceId.value || 1,
          templateId: item.id,
          requestId: `ex${Date.now()}${Math.floor(Math.random() * 1000)}`.slice(0, 32),
        });
        await refreshAfterExchange();
        useWalletStore().warm('UNUSED', true).catch(() => undefined);
        afterBurst = () => {
          uni.showModal({
            title: '兑换成功，已存入卡包',
            content: '可以去卡包亮码。打开服务通知后，发券或快过期时会提醒你。',
            confirmText: '允许接收通知',
            cancelText: '去卡包',
            success(next) {
              if (next.confirm) grantSubscribe('exchange');
              else useDeskStore().member = 'wallet';
            },
          });
        };
        burst.value = true;
      } catch (error) {
        let text = friendlyMessage(error, '兑换没有完成');
        if (error instanceof HttpError) {
          const tips: Record<string, string> = {
            BALANCE_NOT_ENOUGH: '积分不够哦',
            SUB_COUPON_REQUIRES_MAIN_POINTS: '需要主体消费获得的积分',
            STOCK_EXHAUSTED: '这张券刚被兑完了',
            PER_USER_LIMIT_EXCEEDED: '这张券已达到每人限领张数',
            ALLIANCE_MISMATCH: '这张券不属于当前联盟，请切换联盟',
            TEMPLATE_NOT_EXCHANGEABLE: '这张券已停止兑换',
            TEMPLATE_NOT_AVAILABLE: '这张券已下架',
          };
          text = (error.reasonCode ? tips[error.reasonCode] : undefined) ?? text;
          // 券池/限领状态变了，把旧列表刷掉，别让用户对着过期按钮反复点
          if (error.reasonCode === 'STOCK_EXHAUSTED' || error.reasonCode === 'PER_USER_LIMIT_EXCEEDED') {
            refreshAfterExchange().catch(() => undefined);
          }
        }
        uni.showToast({ title: text, icon: 'none' });
      } finally {
        exchanging.value = false;
      }
    },
  });
}

function onBurstDone() {
  burst.value = false;
  const next = afterBurst;
  afterBurst = null;
  next?.();
}

watch(() => desk.pull, () => { if (props.active) load(true, true); });
watch(() => desk.reach, () => { if (props.active) more(); });

watch(
  () => props.active,
  (on) => {
    if (!on) return;
    session.hydrate();
    hydrate();
    load(true);
  },
  { immediate: true },
);
</script>

<template>
  <view class="pm-page">
    <view class="pm-hero pm-hero--short">
      <view class="pm-hero__glow" />
      <view class="pm-hero__glow2" />
      <view class="pm-hero__inner">
        <view class="hero-top">
          <text class="pm-hero__title">积分商城</text>
          <text class="hero-link" @tap="goPoints">积分明细 ›</text>
        </view>
        <view class="pm-bignum hero-num">
          <text class="pm-bignum__v">{{ currentBalance }}</text>
          <text class="pm-bignum__u">可兑积分</text>
        </view>
        <text class="pm-hero__cap hero-cap">
          {{ currentAllianceName }} · 本联盟账户 {{ currentAccount?.balance ?? 0 }} 分 · 能换 {{ affordableCount }} 件
        </text>
        <text v-if="bridgePoints > 0" class="pm-hero__cap hero-cap">
          含同时加入本联盟的商家所发 {{ bridgePoints }} 分（兑换时从原联盟账户扣减）
        </text>
        <text v-if="options" class="pm-hero__cap hero-cap">
          主体积分 {{ options.pool.mainPoints }} · 附属积分 {{ options.pool.subPoints }}
        </text>
      </view>
    </view>

    <view class="pm-body">
    <scroll-view v-if="allianceTabs.length > 1" scroll-x class="chips" :show-scrollbar="false">
      <view
        v-for="item in allianceTabs"
        :key="item.id"
        class="chip"
        :class="{ on: item.id === allianceId }"
        @tap="switchAlliance(item.id)"
      >{{ item.name }}</view>
    </scroll-view>

      <view v-if="showSkeleton" class="goods">
        <view v-for="i in 4" :key="i" class="pm-skel skel-good" />
      </view>
      <view v-else-if="errorText && !list.length" class="pm-card fail">
        <text class="fail__t">{{ errorText }}</text>
      </view>
      <view v-else-if="!list.length" class="pm-card pm-empty">
        <view class="pm-empty__t">{{ currentAllianceName }}暂无可兑换的券</view>
        <view class="pm-empty__d">每个联盟的商城各自独立，可切换上方联盟查看</view>
      </view>
      <template v-else>
        <view class="goods">
          <view
            v-for="(item, index) in list"
            :key="item.id"
            class="good tap-card list-rise"
            :class="{ dis: !item.affordable }"
            :style="{ animationDelay: Math.min(index, 8) * 50 + 'ms' }"
            hover-class="press"
            @tap="ask(item)"
          >
            <view class="pic" :class="index % 2 ? 'pic--blue' : ''">
              <text class="pic__cur">¥</text>
              <text class="pic__val">{{ item.face }}</text>
              <text
                v-if="item.remainingStock > 0 && item.remainingStock <= 10"
                class="stock"
              >仅剩 {{ item.remainingStock }}</text>
            </view>
            <view class="info">
              <text class="nm">{{ item.name }}</text>
              <view class="price">
                <text class="b">{{ item.cost }}</text>
                <text class="muted">积分</text>
              </view>
              <view class="btn">{{ btnText(item) }}</view>
              <text v-if="item.payWithText" class="hint">{{ item.payWithText }}</text>
              <text v-if="item.perUserLimit > 0" class="hint">每人限兑 {{ item.perUserLimit }} 张</text>
            </view>
          </view>
        </view>
        <text v-if="loadingMore || exchanging" class="more">{{ exchanging ? '正在兑换…' : '正在加载…' }}</text>
        <text v-else-if="list.length >= total || list.length >= 50" class="more">没有更多了</text>
      </template>
    </view>
    <success-burst :visible="burst" text="兑换成功" @done="onBurstDone" />
  </view>
</template>

<style scoped>
.hero-top { display: flex; align-items: center; justify-content: space-between; }
.hero-link { font-size: 22rpx; color: rgba(255, 255, 255, 0.6); padding: 4rpx 8rpx; }
.hero-num { margin-top: 16rpx; }
.hero-cap { display: block; margin-top: 10rpx; }

.chips { white-space: nowrap; width: 100%; margin-bottom: 18rpx; }
.chip {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 14rpx 30rpx; margin-right: 12rpx; border-radius: 999rpx;
  background: #fff; border: 1rpx solid #eaf0f2; color: #6d818b; font-size: 24rpx;
}
.chip.on { background: #07262f; border-color: #07262f; color: #fff; font-weight: 700; }

.goods { display: flex; flex-wrap: wrap; gap: 20rpx; }
.skel-good { width: calc(50% - 10rpx); height: 400rpx; border-radius: 32rpx; }
.good {
  width: calc(50% - 10rpx); background: #fff; border: 1rpx solid #eaf0f2;
  border-radius: 32rpx; overflow: hidden; box-sizing: border-box;
  box-shadow: 0 8rpx 28rpx rgba(10, 60, 58, 0.05);
}
.good.dis { opacity: 0.66; }
.pic {
  position: relative; height: 168rpx; display: flex; align-items: baseline; justify-content: center;
  padding-top: 52rpx; box-sizing: border-box;
  background: linear-gradient(150deg, #e8fbf7, #d3f3ec); color: #00766a;
}
.pic--blue { background: linear-gradient(150deg, #eaf2ff, #d9e8ff); color: #1c6dd0; }
.pic__cur { font-size: 24rpx; margin-right: 2rpx; }
.pic__val { font-size: 52rpx; font-weight: 800; line-height: 1; letter-spacing: -1rpx; }
.stock {
  position: absolute; right: 14rpx; top: 14rpx;
  padding: 4rpx 14rpx; border-radius: 999rpx;
  background: #f5484d; color: #fff; font-size: 18rpx; font-weight: 700;
}
.info { padding: 20rpx 22rpx 22rpx; }
.nm {
  display: block; font-size: 26rpx; font-weight: 700; color: #0e1f26;
  line-height: 1.35; min-height: 70rpx;
}
.price { margin-top: 8rpx; display: flex; align-items: baseline; gap: 6rpx; }
.b { font-size: 34rpx; font-weight: 800; color: #0e1f26; }
.muted { color: #8a9aa3; font-size: 20rpx; }
.btn {
  margin-top: 16rpx; height: 62rpx; line-height: 62rpx; text-align: center;
  border-radius: 999rpx; background: linear-gradient(135deg, #00d6b2, #19a7f8);
  color: #fff; font-size: 24rpx; font-weight: 700;
}
.good.dis .btn { background: #eef2f3; color: #a8b6bd; }
.hint {
  display: block; margin-top: 10rpx; text-align: center;
  color: #b3c0c7; font-size: 18rpx; line-height: 1.3;
}
.more { display: block; text-align: center; color: #8a9aa3; font-size: 22rpx; padding: 24rpx 0; }
.fail__t { font-size: 26rpx; color: #c0342f; line-height: 1.6; }
</style>
