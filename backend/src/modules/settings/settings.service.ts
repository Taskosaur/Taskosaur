import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CryptoService } from '../../common/crypto.service';

/**
 * What a global encrypted value looks like over the HTTP API. Same string the
 * admin config page uses, so the admin save path's existing guard against
 * writing a masked value back still matches.
 */
export const MASKED_SETTING_VALUE = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';

@Injectable()
export class SettingsService {
  constructor(
    private prisma: PrismaService,
    private crypto: CryptoService,
  ) {}

  /**
   * Locates a setting without decrypting it, user-specific row first and the
   * global row as the fallback. Shared by the trusted read below and the
   * user-facing one, so the two cannot drift apart over which row they found.
   */
  private async resolve(
    key: string,
    userId?: string,
  ): Promise<{ value: string | null; isEncrypted: boolean; isGlobal: boolean } | null> {
    if (userId) {
      const userSetting = await this.prisma.settings.findUnique({
        where: {
          userId_key: {
            // Using the composite unique constraint [userId, key]
            userId,
            key,
          },
        },
      });

      if (userSetting) {
        return {
          value: userSetting.value,
          isEncrypted: userSetting.isEncrypted,
          isGlobal: false,
        };
      }
    }

    // If user-specific setting doesn't exist or no userId provided, try to get global setting (where userId is null)
    // Use findFirst instead of findUnique for global settings to avoid composite constraint issues
    const globalSetting = await this.prisma.settings.findFirst({
      where: {
        key,
        userId: null, // Global setting
      },
    });

    if (!globalSetting) {
      return null;
    }

    return {
      value: globalSetting.value,
      isEncrypted: globalSetting.isEncrypted,
      isGlobal: true,
    };
  }

  /**
   * Get a setting value, prioritizing user-specific settings over global ones.
   *
   * This is the trusted, in-process read: it decrypts whatever it finds, and
   * the mail sender and the OIDC client depend on that. It must not be called
   * on behalf of an HTTP caller; getForCaller is the one for that.
   *
   * @param key The setting key to retrieve
   * @param userId Optional user ID to retrieve user-specific settings
   * @param defaultValue Default value if setting is not found
   */
  async get(key: string, userId?: string, defaultValue?: string): Promise<string | null> {
    const found = await this.resolve(key, userId);

    const finalValue = found?.value ?? defaultValue ?? null;

    if (found?.isEncrypted && finalValue) {
      return this.crypto.decrypt(finalValue);
    }

    return finalValue;
  }

  /**
   * The read behind GET /settings/:key.
   *
   * A caller's own setting is their own, so it is decrypted as before. A global
   * encrypted value is not: those are instance secrets written by the admin
   * config page, smtp_pass and sso_client_secret among them, and this endpoint
   * is reachable by any authenticated user. It used to return them in
   * plaintext, which handed every member the mail relay password and the
   * OIDC client secret. It now reports that a value is set without disclosing
   * it, the way the admin API already did.
   */
  async getForCaller(key: string, userId: string, defaultValue?: string): Promise<string | null> {
    const found = await this.resolve(key, userId);

    if (!found) {
      return defaultValue ?? null;
    }

    if (found.isGlobal && found.isEncrypted) {
      return found.value ? MASKED_SETTING_VALUE : found.value;
    }

    if (found.isEncrypted && found.value) {
      return this.crypto.decrypt(found.value);
    }

    return found.value;
  }

  /**
   * Set a setting value for a specific user or globally
   * @param key The setting key to set
   * @param value The value to set
   * @param userId Optional user ID - if provided, sets user-specific setting; otherwise sets global setting
   * @param description Optional description
   * @param category Setting category
   * @param isEncrypted Whether the value should be encrypted
   */
  async set(
    key: string,
    value: string,
    userId?: string,
    description?: string,
    category?: string,
    isEncrypted?: boolean,
  ): Promise<void> {
    const finalValue = isEncrypted ? this.crypto.encrypt(value) : value;

    if (userId) {
      // User-specific setting
      await this.prisma.settings.upsert({
        where: {
          userId_key: {
            userId,
            key,
          },
        },
        update: {
          value: finalValue,
          description: description || undefined,
          category: category || 'general',
          isEncrypted: isEncrypted || false,
          updatedAt: new Date(),
        },
        create: {
          key,
          value: finalValue,
          userId,
          description: description || undefined,
          category: category || 'general',
          isEncrypted: isEncrypted || false,
        },
      });
    } else {
      // Global setting (userId is null)
      // Query for existing global setting specifically
      const existingGlobal = await this.prisma.settings.findFirst({
        where: {
          key,
          userId: null,
        },
      });

      if (existingGlobal) {
        // Update existing global setting
        await this.prisma.settings.update({
          where: {
            id: existingGlobal.id,
          },
          data: {
            value: finalValue,
            description: description || undefined,
            category: category || 'general',
            isEncrypted: isEncrypted || false,
            updatedAt: new Date(),
          },
        });
      } else {
        // Create new global setting
        await this.prisma.settings.create({
          data: {
            key,
            value: finalValue,
            userId: null, // Global setting
            description: description || undefined,
            category: category || 'general',
            isEncrypted: isEncrypted || false,
          },
        });
      }
    }
  }

  /**
   * Get all settings for a specific user, falling back to global settings if needed
   * @param userId Optional user ID to get user-specific settings
   * @param category Optional category to filter settings
   */
  async getAll(
    userId?: string,
    category?: string,
  ): Promise<
    Array<{
      key: string;
      value: string | null;
      description: string | null;
      category: string;
      isUserSpecific: boolean; // Indicates if this is a user-specific setting
      isEncrypted: boolean;
    }>
  > {
    // First get user-specific settings
    const userSettings = userId
      ? await this.prisma.settings.findMany({
          where: {
            userId,
            ...(category ? { category } : {}),
          },
          select: {
            key: true,
            value: true,
            description: true,
            category: true,
            isEncrypted: true,
          },
          orderBy: {
            key: 'asc',
          },
        })
      : [];

    // Convert user settings to the proper format with isUserSpecific flag and decryption
    const userSettingsWithFlag = userSettings.map((setting) => ({
      ...setting,
      value:
        setting.isEncrypted && setting.value ? this.crypto.decrypt(setting.value) : setting.value,
      isUserSpecific: true,
    }));

    // Get global settings that don't conflict with user-specific ones
    const userSettingKeys = new Set(userSettings.map((setting) => setting.key));

    const globalWhereCondition: any = { userId: null };
    if (category) {
      globalWhereCondition.category = category;
    }

    const globalSettings = await this.prisma.settings.findMany({
      where: globalWhereCondition,
      select: {
        key: true,
        value: true,
        description: true,
        category: true,
        isEncrypted: true,
      },
      orderBy: {
        key: 'asc',
      },
    });

    // Filter out global settings that have been overridden by user-specific settings
    const filteredGlobalSettings = globalSettings.filter(
      (setting) => !userSettingKeys.has(setting.key),
    );

    // Convert global settings to the proper format with isUserSpecific flag and decryption
    const globalSettingsWithFlag = filteredGlobalSettings.map((setting) => ({
      ...setting,
      value:
        setting.isEncrypted && setting.value ? this.crypto.decrypt(setting.value) : setting.value,
      isUserSpecific: false,
    }));

    // Combine user-specific and global settings (user-specific take precedence)
    return [...userSettingsWithFlag, ...globalSettingsWithFlag];
  }

  /**
   * The listing behind GET /settings.
   *
   * Same rule as getForCaller: the caller's own values come back as they are,
   * and a global encrypted value is withheld. getAll decrypts everything it
   * finds, including the global secrets, so this endpoint was handing them to
   * any authenticated user, by category or in bulk.
   */
  async getAllForCaller(
    userId: string,
    category?: string,
  ): Promise<
    Array<{
      key: string;
      value: string | null;
      description: string | null;
      category: string;
      isUserSpecific: boolean;
      isEncrypted: boolean;
    }>
  > {
    const settings = await this.getAll(userId, category);

    return settings.map((setting) =>
      !setting.isUserSpecific && setting.isEncrypted && setting.value
        ? { ...setting, value: MASKED_SETTING_VALUE }
        : setting,
    );
  }

  /**
   * Delete a setting for a specific user or globally
   * @param key The setting key to delete
   * @param userId Optional user ID - if provided, deletes user-specific setting; otherwise deletes global setting
   */
  async delete(key: string, userId?: string): Promise<void> {
    if (userId) {
      // Delete user-specific setting
      await this.prisma.settings.deleteMany({
        where: {
          userId,
          key,
        },
      });
    } else {
      // Delete global setting (userId is null)
      await this.prisma.settings.deleteMany({
        where: {
          key,
          userId: null,
        },
      });
    }
  }

  /**
   * Check if a setting exists (either user-specific or global)
   * @param key The setting key to check
   * @param userId Optional user ID
   */
  async exists(key: string, userId?: string): Promise<boolean> {
    // Check if user-specific setting exists
    if (userId) {
      const userCount = await this.prisma.settings.count({
        where: {
          userId,
          key,
        },
      });

      if (userCount > 0) {
        return true;
      }
    }

    // Check if global setting exists
    const globalCount = await this.prisma.settings.count({
      where: {
        key,
        userId: null,
      },
    });

    return globalCount > 0;
  }

  /**
   * Get all global settings (where userId is null)
   */
  async getGlobalSettings(category?: string): Promise<
    Array<{
      key: string;
      value: string | null;
      description: string | null;
      category: string;
      isEncrypted: boolean;
    }>
  > {
    const settings = await this.prisma.settings.findMany({
      where: {
        userId: null,
        ...(category ? { category } : {}),
      },
      select: {
        key: true,
        value: true,
        description: true,
        category: true,
        isEncrypted: true,
      },
      orderBy: {
        key: 'asc',
      },
    });

    return settings.map((setting) => ({
      ...setting,
      value:
        setting.isEncrypted && setting.value ? this.crypto.decrypt(setting.value) : setting.value,
    }));
  }

  /**
   * Bulk set multiple settings at once for a specific user
   * @param settings Array of settings to save
   * @param userId User ID to associate settings with
   */
  async bulkSet(
    settings: Array<{
      key: string;
      value: string;
      description?: string;
      category?: string;
      isEncrypted?: boolean;
    }>,
    userId: string,
  ): Promise<void> {
    // Use a transaction to ensure all settings are saved atomically
    await this.prisma.$transaction(
      settings.map((setting) => {
        const finalValue = setting.isEncrypted ? this.crypto.encrypt(setting.value) : setting.value;

        return this.prisma.settings.upsert({
          where: {
            userId_key: {
              userId,
              key: setting.key,
            },
          },
          update: {
            value: finalValue,
            description: setting.description || undefined,
            category: setting.category || 'general',
            isEncrypted: setting.isEncrypted || false,
            updatedAt: new Date(),
          },
          create: {
            key: setting.key,
            value: finalValue,
            userId,
            description: setting.description || undefined,
            category: setting.category || 'general',
            isEncrypted: setting.isEncrypted || false,
          },
        });
      }),
    );
  }
}
