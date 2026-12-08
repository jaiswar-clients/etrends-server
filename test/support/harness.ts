import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Connection, Model, createConnection } from 'mongoose';
import { ConfigService } from '@/common/config/services/config.service';
import { LoggerService } from '@/common/logger/services/logger.service';
import { MailService } from '@/common/mail/service/mail.service';
import { StorageService } from '@/common/storage/services/storage.service';
import { AMC, AMCSchema } from '@/db/schema/amc/amc.schema';
import { Client, ClientSchema } from '@/db/schema/client.schema';
import {
  AdditionalService,
  AdditionalServiceSchema,
} from '@/db/schema/order/additional-service.schema';
import {
  Customization,
  CustomizationSchema,
} from '@/db/schema/order/customization.schema';
import { License, LicenseSchema } from '@/db/schema/order/license.schema';
import { Order, OrderSchema } from '@/db/schema/order/product-order.schema';
import { Product, ProductSchema } from '@/db/schema/product.schema';
import {
  EmailTemplate,
  EmailTemplateSchema,
} from '@/db/schema/reminders/email.template.schema';
import {
  Reminder,
  ReminderSchema,
} from '@/db/schema/reminders/reminder.schema';
import { ClientService } from '@/modules/client/services/client.service';
import { OrderService } from '@/modules/order/services/order.service';
import { ReminderService } from '@/modules/reminder/services/reminder.service';
import { DashboardDrilldownService } from '@/modules/report/services/dashboard-drilldown.service';
import { RevenueCalculatorService } from '@/modules/report/services/revenue-calculator.service';
import { Fixtures, makeFixtures } from './fixtures';

export interface HarnessModels {
  order: Model<any>;
  license: Model<any>;
  customization: Model<any>;
  additionalService: Model<any>;
  product: Model<any>;
  client: Model<any>;
  amc: Model<any>;
  reminder: Model<any>;
  emailTemplate: Model<any>;
}

type LoggerMocks = Record<
  'log' | 'warn' | 'error' | 'debug' | 'verbose' | 'trace' | 'setContext',
  jest.Mock
>;

export interface Harness {
  models: HarnessModels;
  fx: Fixtures;
  /** The real services, wired to the real models of the in-memory database. */
  orderService: OrderService;
  revenue: RevenueCalculatorService;
  drilldown: DashboardDrilldownService;
  clientService: ClientService;
  reminderService: ReminderService;
  storage: StorageService;
  /** Stubs: nothing is logged and no e-mail is ever sent. */
  logger: LoggerMocks;
  mail: { sendMail: jest.Mock; sendMailWithoutTemplate: jest.Mock };
  /** FILES_PATH of the real StorageService: a temp folder, emptied before every test. */
  filesDir: string;
  /** A test that expects a service to log an error (a 400 / 404 path) calls this. */
  errorsAllowed: boolean;
  allowErrors(): void;
  /** Empties every collection and the files folder, clears the stubs. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** Tests only talk to a MongoDB on this machine. */
const assertLocal = (uri: string): void => {
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(uri)) {
    throw new Error(
      'Tests only run against a local MongoDB. Refusing to connect to: ' +
        uri.replace(/\/\/[^@/]*@/, '//***@'),
    );
  }
};

/**
 * Boots the database and builds the real services around it.
 *  - MongoDB: an in-memory mongod (mongodb-memory-server), one per test file, or
 *    the local server named by TEST_MONGO_URI (e.g. a Docker container).
 *    Either way each file gets its own database, dropped at the end.
 *  - Models: the REAL schemas of src/db/schema, so casting (Mixed paths!) and
 *    the mongoose-delete plugin behave as in production.
 *  - Services: OrderService, RevenueCalculatorService, DashboardDrilldownService,
 *    ClientService, ReminderService and StorageService, resolved by Nest from the
 *    real models; only the logger, the mail service and the config are stubs.
 */
export const createHarness = async (
  into: Partial<Harness> = {},
): Promise<Harness> => {
  const h = into as Harness;

  const external = process.env.TEST_MONGO_URI;
  let mongod: MongoMemoryServer | undefined;
  let baseUri: string;
  if (external) {
    baseUri = external;
  } else {
    mongod = await MongoMemoryServer.create({
      binary: { version: process.env.MONGOMS_VERSION || '8.0.34' },
    });
    baseUri = mongod.getUri();
  }
  assertLocal(baseUri);

  const dbName = 'etrends_test_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const connection: Connection = await createConnection(baseUri, {
    dbName,
  }).asPromise();

  const register = (cls: { name: string }, schema: any): Model<any> =>
    connection.model(cls.name, schema);
  const models: HarnessModels = {
    order: register(Order, OrderSchema),
    license: register(License, LicenseSchema),
    customization: register(Customization, CustomizationSchema),
    additionalService: register(AdditionalService, AdditionalServiceSchema),
    product: register(Product, ProductSchema),
    client: register(Client, ClientSchema),
    amc: register(AMC, AMCSchema),
    reminder: register(Reminder, ReminderSchema),
    emailTemplate: register(EmailTemplate, EmailTemplateSchema),
  };
  await Promise.all(Object.values(models).map((model) => model.init()));

  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etrends-files-'));
  const logger: LoggerMocks = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
    trace: jest.fn(),
    setContext: jest.fn(),
  };
  const mail = {
    sendMail: jest.fn().mockResolvedValue('sent'),
    sendMailWithoutTemplate: jest.fn().mockResolvedValue('sent'),
  };
  const settings: Record<string, unknown> = {
    FILES_PATH: filesDir,
    APP_URL: 'http://api.test',
    CLIENT_URL: 'http://client.test',
    INTERNAL_TEAM_EMAIL: 'team@example.com',
    EMAIL_ID: 'amc@example.com',
    TURN_OFF_EMAIL_REMINDER: false,
  };

  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      OrderService,
      RevenueCalculatorService,
      DashboardDrilldownService,
      ClientService,
      ReminderService,
      StorageService,
      { provide: getModelToken(Order.name), useValue: models.order },
      { provide: getModelToken(License.name), useValue: models.license },
      {
        provide: getModelToken(Customization.name),
        useValue: models.customization,
      },
      {
        provide: getModelToken(AdditionalService.name),
        useValue: models.additionalService,
      },
      { provide: getModelToken(Product.name), useValue: models.product },
      { provide: getModelToken(Client.name), useValue: models.client },
      { provide: getModelToken(AMC.name), useValue: models.amc },
      { provide: getModelToken(Reminder.name), useValue: models.reminder },
      {
        provide: getModelToken(EmailTemplate.name),
        useValue: models.emailTemplate,
      },
      { provide: LoggerService, useValue: logger },
      { provide: MailService, useValue: mail },
      {
        provide: ConfigService,
        useValue: { get: (key: string) => settings[key] },
      },
      { provide: CACHE_MANAGER, useValue: {} },
    ],
  }).compile();

  h.models = models;
  h.fx = makeFixtures(models);
  h.orderService = moduleRef.get(OrderService);
  h.revenue = moduleRef.get(RevenueCalculatorService);
  h.drilldown = moduleRef.get(DashboardDrilldownService);
  h.clientService = moduleRef.get(ClientService);
  h.reminderService = moduleRef.get(ReminderService);
  h.storage = moduleRef.get(StorageService);
  h.logger = logger;
  h.mail = mail;
  h.filesDir = filesDir;
  h.errorsAllowed = false;
  h.allowErrors = () => {
    h.errorsAllowed = true;
  };
  h.reset = async () => {
    await Promise.all(
      Object.values(models).map((model) => model.collection.deleteMany({})),
    );
    fs.rmSync(filesDir, { recursive: true, force: true });
    fs.mkdirSync(filesDir, { recursive: true });
    Object.values(logger).forEach((fn) => fn.mockClear());
    mail.sendMail.mockClear();
    mail.sendMailWithoutTemplate.mockClear();
    h.errorsAllowed = false;
  };
  h.close = async () => {
    await moduleRef.close();
    await connection.dropDatabase();
    await connection.close();
    if (mongod) await mongod.stop();
    fs.rmSync(filesDir, { recursive: true, force: true });
  };
  return h;
};

/**
 * Registers the hooks every integration spec needs and returns the harness
 * (filled in by beforeAll, so use it inside tests and hooks, not at describe level):
 *
 *   const h = useHarness();
 *   it('...', async () => { const client = await h.fx.client(); ... });
 *
 * After every test the real clock is restored and the test fails if a service
 * logged an error it was not told to expect: several services catch their own
 * failures and return an empty result, which would otherwise look like "no data".
 */
export const useHarness = (): Harness => {
  const h = {} as Harness;
  beforeAll(async () => {
    await createHarness(h);
  }, 180_000);
  beforeEach(async () => {
    await h.reset();
  });
  afterEach(() => {
    jest.useRealTimers();
    if (!h.errorsAllowed && h.logger.error.mock.calls.length > 0) {
      throw new Error(
        'A service logged an error during this test (a swallowed failure?): ' +
          String(h.logger.error.mock.calls[0][0]).slice(0, 500),
      );
    }
  });
  afterAll(async () => {
    await h.close();
  });
  return h;
};
