import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification/notification.module';
import { AiController } from './ai.controller';
import { AiCronService } from './ai-cron.service';
import { AiService } from './ai.service';
import { AiInspectionService } from './chat/ai-inspection.service';
import { ChatController } from './chat/chat.controller';
import { ChatService } from './chat/chat.service';
import { QuotaService } from './chat/quota.service';
import { DeepseekService } from './deepseek.service';
import { LayaService } from './laya.service';
import { AiToolsController } from './tools/ai-tools.controller';
import { AiToolsService } from './tools/ai-tools.service';
import { ZeroProxyController } from './zero-proxy.controller';
import { ZeroProxyService } from './zero-proxy.service';

/** 经营日报 + 经营问数对话 + 平台巡检 + Zero 代理 */
@Module({
  imports: [NotificationModule],
  controllers: [AiController, ChatController, AiToolsController, ZeroProxyController],
  providers: [
    LayaService,
    DeepseekService,
    AiService,
    AiCronService,
    AiToolsService,
    QuotaService,
    ChatService,
    AiInspectionService,
    ZeroProxyService,
  ],
})
export class AiModule {}
