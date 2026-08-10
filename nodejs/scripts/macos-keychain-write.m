#import <Foundation/Foundation.h>
#import <Security/Security.h>

static int fail(const char *message) {
    fprintf(stderr, "%s\n", message);
    return 1;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3) return fail("keychain write requires account and service");

        NSString *account = [NSString stringWithUTF8String:argv[1]];
        NSString *service = [NSString stringWithUTF8String:argv[2]];
        NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        NSString *rawValue = [[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding];
        if (rawValue == nil) return fail("keychain input is not UTF-8");

        NSString *value = [rawValue stringByTrimmingCharactersInSet:[NSCharacterSet newlineCharacterSet]];
        if (value.length == 0) return fail("keychain input is empty");

        NSDictionary *identity = @{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrAccount: account,
            (__bridge id)kSecAttrService: service,
        };
        NSMutableDictionary *record = [identity mutableCopy];
        record[(__bridge id)kSecValueData] = [value dataUsingEncoding:NSUTF8StringEncoding];
        record[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;

        OSStatus status = SecItemAdd((__bridge CFDictionaryRef)record, NULL);
        if (status == errSecDuplicateItem) {
            NSDictionary *attributes = @{
                (__bridge id)kSecValueData: [value dataUsingEncoding:NSUTF8StringEncoding],
                (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            };
            status = SecItemUpdate(
                (__bridge CFDictionaryRef)identity,
                (__bridge CFDictionaryRef)attributes
            );
        }

        if (status != errSecSuccess) return fail("keychain write failed");
        return 0;
    }
}
