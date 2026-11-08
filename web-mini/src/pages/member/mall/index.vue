<script setup lang="ts">
import { onLoad } from '@dcloudio/uni-app';

/**
 * 积分商城已取消。保留旧路径只为兼容老版本的分享链接与本地缓存：
 * 统一改道到「逛商家」，兑换区藏进每一家商家的页面里。
 */
onLoad(() => {
  uni.reLaunch({ url: '/pages/member/galaxy/index' });
});
</script>
<template><view class="hold" /></template>
<style scoped>
.hold { min-height: 100vh; background: #f3f7f8; }
</style>
