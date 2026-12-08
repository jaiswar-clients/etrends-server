import { Module } from '@nestjs/common';
import { ClientController } from './controller/client.controller';
import { ClientService } from './services/client.service';
import { MongooseModule } from '@nestjs/mongoose';
import { Client, ClientSchema } from '@/db/schema/client.schema';
import { Order, OrderSchema } from '@/db/schema/order/product-order.schema';
import { Product, ProductSchema } from '@/db/schema/product.schema';
import { AMC, AMCSchema } from '@/db/schema/amc/amc.schema';
import { Reminder, ReminderSchema } from '@/db/schema/reminders/reminder.schema';
import { License, LicenseSchema } from '@/db/schema/order/license.schema';
import {
  Customization,
  CustomizationSchema,
} from '@/db/schema/order/customization.schema';
import {
  AdditionalService,
  AdditionalServiceSchema,
} from '@/db/schema/order/additional-service.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Client.name, schema: ClientSchema },
      { name: Order.name, schema: OrderSchema },
      { name: Product.name, schema: ProductSchema },
      { name: AMC.name, schema: AMCSchema },
      { name: Reminder.name, schema: ReminderSchema },
      { name: License.name, schema: LicenseSchema },
      { name: Customization.name, schema: CustomizationSchema },
      { name: AdditionalService.name, schema: AdditionalServiceSchema },
    ]),
  ],
  controllers: [ClientController],
  providers: [ClientService],
})
export class ClientModule {}
