import { ConfigService } from '@/common/config/services/config.service';
import { LoggerService } from '@/common/logger/services/logger.service';
import { toFileKey } from '@/utils/file-key';
import { Injectable, BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class StorageService {
  private readonly filesPath: string;

  constructor(
    private configService: ConfigService,
    private loggerService: LoggerService,
  ) {
    this.filesPath = this.configService.get('FILES_PATH');
    // Ensure the upload directory exists
    if (!fs.existsSync(this.filesPath)) {
      fs.mkdirSync(this.filesPath, { recursive: true });
    }
  }

  get(filename: string) {
    if (!filename) {
      return null;
    }

    // Stored references may be absolute URLs (legacy rows, wrong APP_URL):
    // use only the key after /v1/files/. Other absolute URLs stay as they are.
    const key = toFileKey(filename);
    if (!key) {
      return null;
    }
    if (/^https?:\/\//i.test(key)) {
      return key;
    }
    if (!this.isSafeKey(key)) {
      return null;
    }

    const filePath = path.join(this.filesPath, key);
    const appUrl = String(this.configService.get('APP_URL') || '').replace(
      /\/+$/,
      '',
    );
    const link = `${appUrl}/v1/files/${encodeURIComponent(key)}`;

    // Keep the reference even when the file is missing: returning null would
    // make the client blank the field and a later save would store "".
    if (!fs.existsSync(filePath)) {
      this.loggerService.warn(
        `Stored file missing on disk, keeping reference: ${key}`,
        'StorageService',
      );
      return link;
    }
    if (!this.isRegularFile(filePath)) {
      return null;
    }

    return link;
  }

  /** A key is a single file name; it must never point outside FILES_PATH. */
  private isSafeKey(key: string): boolean {
    if (!key || key === '.') return false;
    if (key.includes('/') || key.includes('\\')) return false;
    if (key.startsWith('..')) return false;
    return true;
  }

  private isRegularFile(filePath: string): boolean {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  delete(filename: string): void {
    if (!filename) {
      return;
    }
    const key = toFileKey(filename);
    if (!this.isSafeKey(key)) {
      return;
    }
    try {
      const filePath = path.join(this.filesPath, key);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        this.loggerService.log(
          `File deleted: ${filePath}`,
          'StorageService',
        );
      }
    } catch (error: any) {
      this.loggerService.error(
        `Error deleting file: ${error.message}`,
        error.stack,
        'StorageService',
      );
    }
  }

  async uploadFile(file: Express.Multer.File, fileName: string): Promise<string> {
    if (!fileName) {
      throw new BadRequestException('Filename is required');
    }

    if (!file) {
      throw new BadRequestException('File is required');
    }

    if (!this.isSafeKey(fileName)) {
      throw new BadRequestException('Invalid file name');
    }

    try {
      const filePath = path.join(this.filesPath, fileName);
      
      // Create write stream and pipe the file buffer to it
      await fs.promises.writeFile(filePath, file.buffer);
      
      this.loggerService.log(
        `File uploaded successfully: ${filePath}`,
        'StorageService',
      );
      
      return fileName;
    } catch (error: any) {
      this.loggerService.error(
        `Error uploading file: ${error.message}`,
        error.stack,
        'StorageService',
      );
      throw error;
    }
  }
}
