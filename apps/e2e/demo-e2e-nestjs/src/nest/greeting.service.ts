import { Injectable } from '@nestjs/common';

@Injectable()
export class GreetingService {
  greet(name: string): string {
    return `Hello, ${name}, from a Nest provider`;
  }
}
