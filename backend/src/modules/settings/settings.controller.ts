import { Controller, Get, Post, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '@prisma/client';
import { MASKED_SETTING_VALUE, SettingsService } from './settings.service';
import { SetSettingDto, SettingResponseDto, BulkSetSettingsDto } from './dto/settings.dto';

/**
 * These routes carry JwtAuthGuard and nothing else, so any authenticated user
 * reaches them. The reads therefore go through the service's getForCaller /
 * getAllForCaller, which withhold global encrypted values: those are instance
 * secrets written by the admin config page, and this endpoint used to return
 * them decrypted to any member.
 */
@ApiTags('Settings')
@Controller('settings')
@UseGuards(JwtAuthGuard)
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Get all settings' })
  @ApiResponse({ status: 200, type: [SettingResponseDto] })
  async getAllSettings(@CurrentUser() user: User, @Query('category') category?: string) {
    // Get user's specific settings, falling back to global settings when
    // needed, with global secrets withheld rather than decrypted.
    return this.settingsService.getAllForCaller(user.id, category);
  }

  @Get(':key')
  @ApiOperation({ summary: 'Get setting by key' })
  @ApiResponse({ status: 200, type: SettingResponseDto })
  async getSetting(
    @CurrentUser() user: User,
    @Param('key') key: string,
    @Query('defaultValue') defaultValue?: string,
  ) {
    const value = await this.settingsService.getForCaller(key, user.id, defaultValue);
    return { key, value };
  }

  @Post()
  @ApiOperation({ summary: 'Set or update a setting' })
  @ApiResponse({
    status: 201,
    description: 'Setting created/updated successfully',
  })
  async setSetting(@CurrentUser() user: User, @Body() setSettingDto: SetSettingDto) {
    // A client that echoes a withheld value back would otherwise store the
    // mask itself. The admin save path already guards this the same way.
    if (setSettingDto.isEncrypted && setSettingDto.value === MASKED_SETTING_VALUE) {
      return { message: 'Setting unchanged' };
    }

    await this.settingsService.set(
      setSettingDto.key,
      setSettingDto.value,
      user.id, // Associate the setting with the current user
      setSettingDto.description,
      setSettingDto.category,
      setSettingDto.isEncrypted,
    );
    return { message: 'Setting updated successfully' };
  }

  @Post('bulk')
  @ApiOperation({ summary: 'Set or update multiple settings at once' })
  @ApiResponse({
    status: 201,
    description: 'Settings created/updated successfully',
  })
  async bulkSetSettings(@CurrentUser() user: User, @Body() bulkSetSettingsDto: BulkSetSettingsDto) {
    const settings = bulkSetSettingsDto.settings.filter(
      (setting) => !(setting.isEncrypted && setting.value === MASKED_SETTING_VALUE),
    );
    await this.settingsService.bulkSet(settings, user.id);
    return { message: 'Settings updated successfully' };
  }

  @Delete(':key')
  @ApiOperation({ summary: 'Delete a setting' })
  @ApiResponse({ status: 200, description: 'Setting deleted successfully' })
  async deleteSetting(@CurrentUser() user: User, @Param('key') key: string) {
    await this.settingsService.delete(key, user.id); // Delete user-specific setting
    return { message: 'Setting deleted successfully' };
  }
}
