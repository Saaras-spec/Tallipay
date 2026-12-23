import { Injectable, Module } from '@nestjs/common';
import type { User, UserRole } from '@tallipay/database';
import { PrismaService } from '../../database/database.module';

export interface SafeUser {
  id: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export function toSafeUser(user: User): SafeUser {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async findByEmail(email: string): Promise<User | null> {
    return this.prisma.client.user.findUnique({
      where: { email: email.toLowerCase() },
    });
  }

  async findById(id: string): Promise<User | null> {
    return this.prisma.client.user.findUnique({
      where: { id },
    });
  }

  async createCustomer(email: string, passwordHash: string): Promise<User> {
    return this.prisma.client.user.create({
      data: {
        email: email.toLowerCase(),
        passwordHash,
        role: 'CUSTOMER',
      },
    });
  }
}

@Module({
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
