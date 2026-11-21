import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { TaskAttachment } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { promises as fs, existsSync } from 'fs';
import * as path from 'path';
import { StorageService } from '../storage/storage.service';
import { previewContentTypeFor } from '../storage/upload-safety';
import { Response } from 'express';

@Injectable()
export class TaskAttachmentsService implements OnModuleInit {
  private readonly logger = new Logger(TaskAttachmentsService.name);
  private readonly uploadPath = process.env.UPLOAD_DEST || '../uploads';

  constructor(
    private prisma: PrismaService,
    private storageService: StorageService,
  ) {}

  async onModuleInit() {
    // Ensure upload directory exists
    await this.ensureUploadDirectory();
  }

  private async ensureUploadDirectory() {
    try {
      await fs.mkdir(this.uploadPath, { recursive: true });
    } catch (error) {
      this.logger.error('Error creating upload directory:', error);
    }
  }

  private async checkAccess(userId: string, taskIdOrSlug: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      taskIdOrSlug,
    );

    const task = await this.prisma.task.findFirst({
      where: isUuid ? { id: taskIdOrSlug } : { slug: taskIdOrSlug },
      select: {
        id: true,
        projectId: true,
        project: {
          select: {
            workspaceId: true,
            workspace: {
              select: {
                organizationId: true,
              },
            },
          },
        },
      },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        projectMembers: {
          where: { projectId: task.projectId },
          select: { role: true },
        },
        workspaceMembers: {
          where: { workspaceId: task.project.workspaceId },
          select: { role: true },
        },
        organizationMembers: {
          where: {
            organizationId: task.project.workspace.organizationId,
          },
          select: { role: true },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const hasAccess =
      user.projectMembers.length > 0 ||
      user.workspaceMembers.length > 0 ||
      user.organizationMembers.length > 0;

    if (!hasAccess) {
      throw new ForbiddenException('You do not have access to this task');
    }

    return {
      taskId: task.id,
      projectRole: user.projectMembers[0]?.role,
      workspaceRole: user.workspaceMembers[0]?.role,
      organizationRole: user.organizationMembers[0]?.role,
    };
  }

  async create(
    file: Express.Multer.File,
    taskIdOrSlug: string,
    userId: string,
  ): Promise<TaskAttachment> {
    const { taskId } = await this.checkAccess(userId, taskIdOrSlug);

    // Verify task exists and get metadata for storage
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        title: true,
        slug: true,
        project: {
          select: {
            id: true,
            name: true,
            workspace: {
              select: {
                id: true,
                organizationId: true,
              },
            },
          },
        },
      },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    // Validate file size (limit to 50MB)
    const maxFileSize = 50 * 1024 * 1024; // 50MB in bytes
    if (file.size > maxFileSize) {
      throw new BadRequestException('File size cannot exceed 50MB');
    }

    try {
      // Use StorageService to save file (handles both S3 and local storage)
      const { url, key, size } = await this.storageService.saveFile(file, `tasks/${taskId}`);

      // Create attachment record in database
      const attachment = await this.prisma.taskAttachment.create({
        data: {
          taskId: taskId,
          fileName: file.originalname,
          fileSize: size,
          mimeType: file.mimetype,
          url: url, // Will be null for S3, static path for local
          storageKey: key, // Store key for both S3 and local
          createdBy: userId,
        },
        include: {
          task: {
            select: {
              id: true,
              title: true,
              slug: true,
              project: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                },
              },
            },
          },
        },
      });

      return attachment;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(`Failed to upload file: ${error.message}`);
    }
  }

  async findAll(taskIdOrSlug: string, userId: string): Promise<any[]> {
    const { taskId } = await this.checkAccess(userId, taskIdOrSlug);

    const whereClause = taskId ? { taskId } : {};

    const attachments = await this.prisma.taskAttachment.findMany({
      where: whereClause,
      include: {
        task: {
          select: {
            id: true,
            title: true,
            slug: true,
            project: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },
          },
        },
        createdByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            avatar: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Generate presigned URLs for S3 attachments
    const attachmentsWithUrls = await Promise.all(
      attachments.map(async (attachment) => {
        // If URL is null (S3), generate presigned URL; otherwise use stored URL
        const viewUrl = attachment.url
          ? attachment.url
          : attachment.storageKey && (await this.storageService.getFileUrl(attachment.storageKey));

        return {
          ...attachment,
          viewUrl, // Add presigned/static URL for viewing
        };
      }),
    );

    return attachmentsWithUrls;
  }

  async findOne(id: string, userId: string): Promise<any> {
    const attachment = await this.prisma.taskAttachment.findUnique({
      where: { id },
      include: {
        task: {
          select: {
            id: true,
            title: true,
            slug: true,
            description: true,
            taskNumber: true,
            priority: true,
            type: true,
            status: {
              select: {
                id: true,
                name: true,
                color: true,
                category: true,
              },
            },
            project: {
              select: {
                id: true,
                name: true,
                slug: true,
                workspace: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    organization: {
                      select: {
                        id: true,
                        name: true,
                        slug: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        createdByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            username: true,
            avatar: true,
          },
        },
      },
    });

    if (!attachment) {
      throw new NotFoundException('Task attachment not found');
    }

    await this.checkAccess(userId, attachment.taskId);

    // Generate presigned URL for viewing
    const viewUrl = attachment.url
      ? attachment.url
      : attachment.storageKey && (await this.storageService.getFileUrl(attachment.storageKey));

    return {
      ...attachment,
      viewUrl,
    };
  }
  async streamFile(
    attachmentId: string,
    userId: string,
    res: Response,
    isDownload: boolean = false,
  ): Promise<void> {
    // Get attachment details
    const attachment = await this.prisma.taskAttachment.findUnique({
      where: { id: attachmentId },
      select: {
        id: true,
        taskId: true,
        fileName: true,
        mimeType: true,
        fileSize: true,
        url: true,
        storageKey: true,
      },
    });
    if (!attachment) {
      throw new NotFoundException('Attachment not found');
    }

    await this.checkAccess(userId, attachment.taskId);

    // mimeType is whatever the uploader's client claimed at upload time, and a
    // preview renders it in place on this origin. text/html and image/svg+xml
    // were both on the previewable list, so attaching a file and asking to
    // preview it ran script here, with the SPA's token in reach. The server
    // now decides the preview type: anything that cannot carry script is shown
    // as itself, text is shown as text, and the rest is not previewable.
    let contentType = attachment.mimeType;

    if (!isDownload) {
      const previewType = previewContentTypeFor(attachment.mimeType);
      if (!previewType) {
        throw new BadRequestException('File type not previewable');
      }
      contentType = previewType;
    }

    // Set response headers
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', attachment.fileSize);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      isDownload
        ? `attachment; filename="${attachment.fileName}"`
        : `inline; filename="${attachment.fileName}"`,
    );

    // Check if using S3 or local storage
    if (!attachment.url && attachment.storageKey) {
      // Stream from S3
      await this.storageService.streamFromS3(attachment.storageKey, res);
    } else if (attachment.url) {
      // Stream from local storage
      this.storageService.streamFromLocal(attachment.url, res);
    } else {
      throw new NotFoundException('Attachment not found');
    }
  }

  async getTaskAttachments(taskIdOrSlug: string, userId: string): Promise<any[]> {
    const { taskId } = await this.checkAccess(userId, taskIdOrSlug);

    // Verify task exists
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: { id: true },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    const attachments = await this.prisma.taskAttachment.findMany({
      where: { taskId },
      include: {
        createdByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            avatar: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Generate presigned URLs for S3 attachments or return static URLs for local
    const attachmentsWithUrls = await Promise.all(
      attachments.map(async (attachment) => {
        // If URL is null (S3), generate presigned URL; otherwise use stored URL
        const viewUrl = attachment.url
          ? attachment.url
          : attachment.storageKey && (await this.storageService.getFileUrl(attachment.storageKey));

        return {
          ...attachment,
          viewUrl, // Add viewUrl for frontend consumption
        };
      }),
    );

    return attachmentsWithUrls;
  }

  async remove(id: string, requestUserId: string): Promise<TaskAttachment> {
    // Get attachment info
    const attachment = await this.prisma.taskAttachment.findUnique({
      where: { id },
      include: {
        task: {
          select: {
            id: true,
            project: {
              select: {
                id: true,
                workspace: {
                  select: {
                    id: true,
                    organizationId: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!attachment) {
      throw new NotFoundException('Task attachment not found');
    }

    // Check if user has permission to delete
    const { projectRole, workspaceRole, organizationRole } = await this.checkAccess(
      requestUserId,
      attachment.taskId,
    );

    const isAdmin =
      ['OWNER', 'MANAGER', 'SUPER_ADMIN'].includes(projectRole) ||
      ['OWNER', 'MANAGER', 'SUPER_ADMIN'].includes(workspaceRole) ||
      ['OWNER', 'MANAGER', 'SUPER_ADMIN'].includes(organizationRole);

    if (attachment.createdBy !== requestUserId && !isAdmin) {
      throw new ForbiddenException('You do not have permission to delete this attachment');
    }

    // Delete the file from filesystem
    if (attachment.filePath) {
      try {
        if (existsSync(attachment.filePath)) {
          await fs.unlink(attachment.filePath);
        }
      } catch (error) {
        this.logger.error('Error deleting file from filesystem:', error);
        // Continue with database deletion even if file deletion fails
      }
    }

    // Delete from database
    await this.prisma.taskAttachment.delete({
      where: { id },
    });
    return attachment;
  }

  async getAttachmentStats(taskIdOrSlug: string, userId: string): Promise<any> {
    const { taskId } = await this.checkAccess(userId, taskIdOrSlug);

    const whereClause = { taskId };

    const [totalAttachments, totalSize, attachmentsByType, recentUploads] = await Promise.all([
      // Total attachments count
      this.prisma.taskAttachment.count({
        where: whereClause,
      }),

      // Total file size
      this.prisma.taskAttachment.aggregate({
        where: whereClause,
        _sum: { fileSize: true },
      }),

      // Attachments by MIME type
      this.prisma.taskAttachment.groupBy({
        by: ['mimeType'],
        where: whereClause,
        _count: { mimeType: true },
        _sum: { fileSize: true },
      }),

      // Recent uploads (last 7 days)
      this.prisma.taskAttachment.count({
        where: {
          ...whereClause,
          createdAt: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          },
        },
      }),
    ]);

    // Group by file category
    const fileCategories = attachmentsByType.reduce(
      (acc, item) => {
        let category = 'Other';

        if (item.mimeType.startsWith('image/')) {
          category = 'Images';
        } else if (
          item.mimeType.includes('pdf') ||
          item.mimeType.includes('document') ||
          item.mimeType.includes('word')
        ) {
          category = 'Documents';
        } else if (item.mimeType.startsWith('text/')) {
          category = 'Text Files';
        } else if (
          item.mimeType.includes('zip') ||
          item.mimeType.includes('rar') ||
          item.mimeType.includes('compressed')
        ) {
          category = 'Archives';
        }

        if (!acc[category]) {
          acc[category] = { count: 0, totalSize: 0 };
        }

        acc[category].count += item._count.mimeType;
        acc[category].totalSize += item._sum.fileSize || 0;

        return acc;
      },
      {} as Record<string, { count: number; totalSize: number }>,
    );

    return {
      totalAttachments,
      totalSizeBytes: totalSize._sum.fileSize || 0,
      totalSizeMB: Math.round(((totalSize._sum.fileSize || 0) / (1024 * 1024)) * 100) / 100,
      fileCategories,
      recentUploads,
    };
  }

  // Helper method to generate safe file path
  async generateFilePath(originalName: string, taskId: string): Promise<string> {
    // We allow both UUIDs and slugs as taskId here

    const timestamp = Date.now();
    const randomString = Math.random().toString(36).substring(2, 15);
    // const _fileExtension = path.extname(originalName);
    const sanitizedName = originalName.replace(/[^a-zA-Z0-9.-]/g, '_');
    const fileName = `${timestamp}_${randomString}_${sanitizedName}`;

    // Create task-specific directory
    const taskDir = path.join(this.uploadPath, taskId);
    if (!existsSync(taskDir)) {
      await fs.mkdir(taskDir, { recursive: true });
    }

    return path.join(taskDir, fileName);
  }

  // Helper method to validate and get file info
  validateFile(file: Express.Multer.File): {
    isValid: boolean;
    error?: string;
  } {
    // File size validation (50MB limit)
    const maxSize = 50 * 1024 * 1024;
    if (file.size > maxSize) {
      return { isValid: false, error: 'File size exceeds 50MB limit' };
    }

    // File type validation
    const allowedMimeTypes = [
      // Images
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
      'image/svg+xml',

      // Documents
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',

      // Text & Data
      'text/plain',
      'text/csv',
      'text/markdown',
      'application/json',
      'application/xml',
      'text/html',
      'text/css',
      'text/javascript',

      // Archives
      'application/zip',
      'application/x-rar-compressed',
      'application/x-7z-compressed',

      // Videos
      'video/mp4',
      'video/webm',
      'video/ogg',
      'video/mpeg',
      'video/quicktime',
      'video/x-msvideo', // .avi
      'video/x-matroska', // .mkv
    ];

    if (!allowedMimeTypes.includes(file.mimetype)) {
      return { isValid: false, error: 'File type not allowed' };
    }

    return { isValid: true };
  }
}
