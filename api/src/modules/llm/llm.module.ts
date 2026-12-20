import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LlmGatewayService } from './llm-gateway.service';

/** Global so the assistant, the resolver and extraction share one set of provider states. */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [LlmGatewayService],
  exports: [LlmGatewayService],
})
export class LlmModule {}
